// thread bindings end to end, with a real TurnRunner and a fake app-server.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { AppServerClient } from "../src/app-server-client.js";
import { startedByLeg } from "../src/leg-depth.js";
import { BindingStore, BindingUnreadable, type ThreadBinding } from "../src/thread-binding.js";
import { createCodexReplyTool, createCodexTool } from "../src/tools.js";
import { TurnRunner } from "../src/turn-runner.js";

const fakeServerPath = fileURLToPath(new URL("./fake-app-server.mjs", import.meta.url));
const distEntry = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const underLeg = startedByLeg();
if (underLeg) console.warn("Skipping the MCP process restart test because this run was started by a leg (AI_LEG_DEPTH is set).");

interface Env {
  dir: string;
  cwd: string;
  stateDir: string;
  logFile: string;
  store: BindingStore;
}

function makeEnv(): Env {
  const dir = mkdtempSync(join(tmpdir(), "binding-test-"));
  const cwd = join(dir, "proj");
  mkdirSync(cwd);
  const stateDir = join(dir, "bindings");
  return {
    dir,
    cwd: realpathSync(cwd),
    stateDir,
    logFile: join(dir, "app-server.log"),
    store: new BindingStore(stateDir),
  };
}

function lines(path: string): Array<Record<string, any>> {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

function calls(env: Env, method: string): Array<Record<string, any>> {
  return lines(env.logFile).filter((l) => l.method === method);
}

async function waitFor(fn: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${label}`);
}

const clients: AppServerClient[] = [];
const mcpClients: Client[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  for (const c of mcpClients.splice(0)) await c.close();
  vi.restoreAllMocks();
});

// a fresh app-server child + runner + tools over env's store: calling it again is a "restart"
async function boot(env: Env, bindings: BindingStore = new BindingStore(env.stateDir)) {
  const client = new AppServerClient({
    command: process.execPath,
    args: [fakeServerPath],
    env: { ...process.env, FAKE_SCENARIO: "binding-log", FAKE_LOG: env.logFile },
  });
  clients.push(client);
  await client.initialize();
  const runner = new TurnRunner(client);
  // a fresh store each boot, so nothing but the files on disk survives a restart
  const deps = { bindings };
  return { runner, codex: createCodexTool(runner, deps), reply: createCodexReplyTool(runner, deps) };
}

const extra = { _meta: undefined, sendNotification: vi.fn(async () => {}) } as any;

const codexInput = {
  prompt: "hi",
  model: undefined,
  effort: undefined,
  profile: undefined,
  cwd: undefined,
  "approval-policy": "never" as const,
  sandbox: "read-only" as const,
  config: undefined,
  "base-instructions": undefined,
  "developer-instructions": undefined,
  "compact-prompt": undefined,
  "timeout-seconds": 900,
};

const replyInput = {
  prompt: "again",
  model: undefined,
  effort: undefined,
  cwd: undefined,
  "timeout-seconds": 900,
};

const textOf = (r: { content: Array<{ type: string; text?: string }> }): string => r.content.map((c) => c.text ?? "").join("\n");

describe("BindingStore", () => {
  const binding = (threadId: string): ThreadBinding => ({
    schema: 1,
    threadId,
    cwd: "/x",
    approvalPolicy: "never",
    sandbox: "read-only",
    createdAt: "2026-10-28T00:00:00Z",
  });

  it("round-trips a binding in sha256(threadId).json, directory 0700, file 0600", async () => {
    const env = makeEnv();
    await env.store.save(binding("t1"));

    expect(await env.store.load("t1")).toEqual(binding("t1"));
    const file = join(env.stateDir, `${createHash("sha256").update("t1").digest("hex")}.json`);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(env.stateDir).mode & 0o777).toBe(0o700);
    expect(readdirSync(env.stateDir)).toEqual([`${createHash("sha256").update("t1").digest("hex")}.json`]);
  });

  it("returns undefined for a thread with no file, and throws BindingUnreadable for corrupt or wrong-schema files", async () => {
    const env = makeEnv();
    expect(await env.store.load("nope")).toBeUndefined();

    await env.store.save(binding("t1"));
    const file = join(env.stateDir, `${createHash("sha256").update("t1").digest("hex")}.json`);
    writeFileSync(file, "{not json");
    await expect(env.store.load("t1")).rejects.toBeInstanceOf(BindingUnreadable);
    writeFileSync(file, JSON.stringify({ ...binding("t1"), schema: 2 }));
    await expect(env.store.load("t1")).rejects.toBeInstanceOf(BindingUnreadable);
  });
});

describe("BindingStore field validation", () => {
  const good: ThreadBinding = {
    schema: 1, threadId: "t1", cwd: "/x", approvalPolicy: "never", sandbox: "read-only",
    model: "mA", createdAt: "2026-10-28T00:00:00Z",
  };

  it.each<[string, Record<string, unknown>]>([
    ["approvalPolicy typo", { approvalPolicy: "never-typo" }],
    ["approvalPolicy on-failure (never stored)", { approvalPolicy: "on-failure" }],
    ["sandbox typo", { sandbox: "read-onyl" }],
    ["cwd number", { cwd: 42 }],
    ["relative cwd", { cwd: "proj" }],
    ["model number", { model: 3 }],
    ["createdAt number", { createdAt: 1 }],
    ["another thread's id", { threadId: "t2" }],
  ])("a valid-json binding with %s is unreadable", async (_name, over) => {
    const env = makeEnv();
    await env.store.save(good);
    const file = join(env.stateDir, `${createHash("sha256").update("t1").digest("hex")}.json`);
    writeFileSync(file, JSON.stringify({ ...good, ...over }));
    await expect(env.store.load("t1")).rejects.toBeInstanceOf(BindingUnreadable);
  });

  it("a malformed binding refuses the reply before thread/resume", async () => {
    const env = makeEnv();
    await (await boot(env)).codex.handler({ ...codexInput, cwd: env.cwd }, extra);
    const [file] = readdirSync(env.stateDir);
    const path = join(env.stateDir, file);
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), approvalPolicy: "never-typo", sandbox: "read-onyl" }));
    const { reply } = await boot(env);

    const result = await reply.handler({ ...replyInput, threadId: "t1" }, extra);

    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/no readable binding/);
    expect(calls(env, "thread/resume")).toHaveLength(0);
    expect(calls(env, "turn/start")).toHaveLength(1);
  });
});

describe("codex thread binding", () => {
  it("starts with the caller's settings, sends no config, and writes a schema-1 binding", async () => {
    const env = makeEnv();
    const { codex } = await boot(env);

    const result = await codex.handler({ ...codexInput, cwd: env.cwd, model: "mA", "approval-policy": "on-request" }, extra);

    expect(result.isError).toBeFalsy();
    const [{ params }] = calls(env, "thread/start");
    expect(params).toMatchObject({ cwd: env.cwd, approvalPolicy: "on-request", sandbox: "read-only", model: "mA" });
    expect(params).not.toHaveProperty("config");
    const [file] = readdirSync(env.stateDir);
    expect(JSON.parse(readFileSync(join(env.stateDir, file), "utf8"))).toEqual({
      schema: 1,
      threadId: "t1",
      cwd: env.cwd,
      approvalPolicy: "on-request",
      sandbox: "read-only",
      model: "mA",
      createdAt: expect.any(String),
    });
  });

  it("without a cwd the thread is bound to the launch directory's real path", async () => {
    const env = makeEnv();
    const { codex } = await boot(env);

    await codex.handler({ ...codexInput, cwd: undefined }, extra);

    const launchDir = realpathSync(process.cwd());
    expect(calls(env, "thread/start")[0].params.cwd).toBe(launchDir);
    expect((await env.store.load("t1"))?.cwd).toBe(launchDir);
  });

  it("two threads never overwrite each other's binding", async () => {
    const env = makeEnv();
    const { codex } = await boot(env);

    await codex.handler({ ...codexInput, cwd: env.cwd, model: "mA" }, extra);
    await codex.handler({ ...codexInput, cwd: env.cwd, model: "mB", sandbox: "workspace-write" }, extra);

    expect(await env.store.load("t1")).toMatchObject({ threadId: "t1", model: "mA", sandbox: "read-only" });
    expect(await env.store.load("t2")).toMatchObject({ threadId: "t2", model: "mB", sandbox: "workspace-write" });
  });

  it("a failed binding save returns an error and the thread is never used", async () => {
    const env = makeEnv();
    writeFileSync(env.stateDir, "i am a file, not a directory");
    const { codex } = await boot(env);

    const result = await codex.handler({ ...codexInput, cwd: env.cwd }, extra);

    expect(result.isError).toBe(true);
    expect(calls(env, "turn/start")).toHaveLength(0);
  });

  it("codex with any caller config is refused before thread/start", async () => {
    const env = makeEnv();
    const { codex } = await boot(env);
    const stderr = vi.spyOn(process.stderr, "write");
    const spies = (["log", "error", "warn", "info", "debug"] as const).map((m) => vi.spyOn(console, m));

    const config = { mcp_servers: { example: { env: { TOKEN: "S3CR3T" } } } };
    const result = await codex.handler({ ...codexInput, cwd: env.cwd, config }, extra);

    expect(result.isError).toBe(true);
    expect(calls(env, "thread/start")).toHaveLength(0);
    expect(JSON.stringify(result)).not.toContain("S3CR3T");
    expect(textOf(result)).toContain("Codex loads MCP servers only from its own configuration.");
    expect(JSON.stringify([...stderr.mock.calls, ...spies.flatMap((s) => s.mock.calls)])).not.toContain("S3CR3T");
    for (const name of readdirSync(env.dir, { recursive: true, encoding: "utf8" })) {
      const path = join(env.dir, name);
      if (statSync(path).isFile()) expect(readFileSync(path, "utf8")).not.toContain("S3CR3T");
    }
  });
});

describe("codex-reply thread binding", () => {
  it.each([
    ["valid", { grantRevision: 1, ticketId: "1".repeat(32) }],
    ["unusable", { grantRevision: "obsolete", ticketId: "unused" }],
  ])("resumes a schema-1 binding with %s legacy metadata and no config", async (_name, legacy) => {
    const env = makeEnv();
    const binding = {
      schema: 1, threadId: "t1", cwd: env.cwd, approvalPolicy: "on-request", sandbox: "workspace-write",
      model: "mA", createdAt: "2026-10-28T00:00:00Z",
    };
    mkdirSync(env.stateDir);
    const file = join(env.stateDir, `${createHash("sha256").update("t1").digest("hex")}.json`);
    writeFileSync(file, JSON.stringify({
      ...binding, project: "p1", grantId: "g1", expiresAt: "2026-11-28T00:00:00Z", effectiveHash: "h1", ...legacy,
    }));
    const { reply } = await boot(env);

    const result = await reply.handler({ ...replyInput, threadId: "t1", cwd: env.cwd, model: "mB" }, extra);

    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toBe("again");
    const [{ params }] = calls(env, "thread/resume");
    expect(params).toMatchObject({ threadId: "t1", cwd: env.cwd, sandbox: "workspace-write", approvalPolicy: "on-request" });
    expect(params).not.toHaveProperty("config");
    expect(params).not.toHaveProperty("model");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ ...binding, model: "mB" });
  });

  it("reply with no binding after restart is refused", async () => {
    const env = makeEnv();
    const { reply } = await boot(env);

    const result = await reply.handler({ ...replyInput, threadId: "t-unknown" }, extra);

    expect(result.isError).toBe(true);
    expect(calls(env, "thread/resume")).toHaveLength(0);
    expect(calls(env, "turn/start")).toHaveLength(0);
  });

  it("a corrupt binding file refuses the reply", async () => {
    const env = makeEnv();
    await (await boot(env)).codex.handler({ ...codexInput, cwd: env.cwd }, extra);
    const [file] = readdirSync(env.stateDir);
    writeFileSync(join(env.stateDir, file), "{corrupt");
    const { reply } = await boot(env);

    const result = await reply.handler({ ...replyInput, threadId: "t1" }, extra);

    expect(result.isError).toBe(true);
    expect(calls(env, "thread/resume")).toHaveLength(0);
    expect(calls(env, "turn/start")).toHaveLength(1);
  });

  it("reply with a different cwd is refused", async () => {
    const env = makeEnv();
    await (await boot(env)).codex.handler({ ...codexInput, cwd: env.cwd }, extra);
    const other = join(env.dir, "other");
    mkdirSync(other);
    const { reply } = await boot(env);

    const result = await reply.handler({ ...replyInput, threadId: "t1", cwd: other }, extra);

    expect(result.isError).toBe(true);
    expect(calls(env, "thread/resume")).toHaveLength(0);
    expect(calls(env, "turn/start")).toHaveLength(1);
  });

  it("after a restart, a reply's effort is checked against the model the resumed thread runs", async () => {
    const env = makeEnv();
    // no model: before the resume, thread/read reports none, so only a check after it can tell
    await (await boot(env)).codex.handler({ ...codexInput, cwd: env.cwd }, extra);
    const { reply } = await boot(env);

    const refused = await reply.handler({ ...replyInput, threadId: "t1", effort: "turbo" }, extra);

    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain("turbo");
    expect(calls(env, "turn/start")).toHaveLength(1);
  });

  // the binding keeps the model for effort checks; the resume itself names none, since app-server
  // restores the thread's own (switched) model and effort (probe/resume-metadata.log)
  it("a model changed by a reply is saved to the binding, and a resume after a restart names no model", async () => {
    const env = makeEnv();
    await (await boot(env)).codex.handler({ ...codexInput, cwd: env.cwd, model: "mA" }, extra);
    const second = await boot(env);
    expect((await second.reply.handler({ ...replyInput, threadId: "t1", model: "mB" }, extra)).isError).toBeFalsy();
    const file = join(env.stateDir, `${createHash("sha256").update("t1").digest("hex")}.json`);
    expect(JSON.parse(readFileSync(file, "utf8")).model).toBe("mB");

    const { reply } = await boot(env);
    const result = await reply.handler({ ...replyInput, threadId: "t1" }, extra);

    expect(result.isError).toBeFalsy();
    const resumes = calls(env, "thread/resume");
    expect(resumes[resumes.length - 1].params.model).toBeUndefined();
  });

  it("a thread whose binding can't be saved is let go, since its id is never handed back", async () => {
    const env = makeEnv();
    class FailingStore extends BindingStore {
      override async save(): Promise<void> {
        throw new Error("disk full");
      }
    }
    const { codex } = await boot(env, new FailingStore(env.stateDir));

    const result = await codex.handler({ ...codexInput, cwd: env.cwd }, extra);

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("could not save the thread binding");
    await waitFor(() => calls(env, "thread/unsubscribe").length === 1, "the unsaved thread's release");
    expect(calls(env, "thread/unsubscribe")[0].params).toEqual({ threadId: "t1" });
  });

  it("codex-reply's error result mirrors its text in structuredContent.content", async () => {
    const env = makeEnv();
    const { reply } = await boot(env);

    const result = await reply.handler({ ...replyInput, threadId: "t-unknown" }, extra);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ content: textOf(result), threadId: "t-unknown" });
  });

  it("a model change whose turn is cancelled before turn/start is not persisted", async () => {
    const env = makeEnv();
    await (await boot(env)).codex.handler({ ...codexInput, cwd: env.cwd, model: "mA" }, extra);
    const second = await boot(env);
    const cancel = new AbortController();
    // the cancel lands during the effort check, after the resume
    const supportedEfforts = second.runner.supportedEfforts.bind(second.runner);
    vi.spyOn(second.runner, "supportedEfforts").mockImplementation(async (target) => {
      cancel.abort();
      return supportedEfforts(target);
    });

    const result = await second.reply.handler({ ...replyInput, threadId: "t1", model: "m1", effort: "low" }, { ...extra, signal: cancel.signal });

    expect(result.isError).toBe(true);
    expect(calls(env, "turn/start").filter((c) => c.params.threadId === "t1")).toHaveLength(1);
    expect((await env.store.load("t1"))?.model).toBe("mA");
  });

  it("a model change whose turn is never acknowledged is not persisted", async () => {
    const env = makeEnv();
    await (await boot(env)).codex.handler({ ...codexInput, cwd: env.cwd, model: "mA" }, extra);
    const second = await boot(env);

    const result = await second.reply.handler({ ...replyInput, threadId: "t1", model: "mB", prompt: "noack", "timeout-seconds": 1 }, extra);

    expect(result.structuredContent).toMatchObject({ status: "interrupted", turnId: "" });
    expect((await env.store.load("t1"))?.model).toBe("mA");
  });

  it("a model change whose acknowledged turn is then cancelled is saved: app-server applied it", async () => {
    const env = makeEnv();
    await (await boot(env)).codex.handler({ ...codexInput, cwd: env.cwd, model: "mA" }, extra);
    const second = await boot(env);
    const cancel = new AbortController();
    setTimeout(() => cancel.abort(), 200);

    const result = await second.reply.handler({ ...replyInput, threadId: "t1", model: "m1", prompt: "hold" }, { ...extra, signal: cancel.signal });
    writeFileSync(`${env.logFile}.release`, "");

    expect(result.structuredContent).toMatchObject({ status: "interrupted", turnId: "u1" });
    expect((await env.store.load("t1"))?.model).toBe("m1");
  });

  it("two replies' model switches are saved in the order their turns ran", async () => {
    const env = makeEnv();
    await (await boot(env)).codex.handler({ ...codexInput, cwd: env.cwd, model: "mA" }, extra);
    // the first switch's save is slow, so without ordering the second would land first
    class SlowFirstSave extends BindingStore {
      override async save(binding: ThreadBinding): Promise<void> {
        if (binding.model === "m1") await new Promise((r) => setTimeout(r, 300));
        return super.save(binding);
      }
    }
    const second = await boot(env, new SlowFirstSave(env.stateDir));

    await Promise.all([
      second.reply.handler({ ...replyInput, threadId: "t1", model: "m1" }, extra),
      second.reply.handler({ ...replyInput, threadId: "t1", model: "m2" }, extra),
    ]);

    // the two calls can reach the queue in either order: the binding follows the turn that ran last
    const turns = calls(env, "turn/start").filter((c) => c.params.threadId === "t1");
    expect((await env.store.load("t1"))?.model).toBe(turns[turns.length - 1].params.model);
  });

  it.each([
    ["acknowledged and running", true],
    ["not yet acknowledged", false],
  ])("a codex call cancelled while its turn is %s lets go of the thread only after the turn has ended", async (_state, acked) => {
    const env = makeEnv();
    if (acked) writeFileSync(`${env.logFile}.ack`, "");
    const { codex } = await boot(env);
    const cancel = new AbortController();
    setTimeout(() => cancel.abort(), 200);

    const result = await codex.handler({ ...codexInput, cwd: env.cwd, prompt: "noack-run" }, { ...extra, signal: cancel.signal });
    if (!acked) writeFileSync(`${env.logFile}.ack`, "");

    expect(result.structuredContent).toMatchObject({ status: "interrupted", turnId: acked ? "u1" : "" });
    await waitFor(() => calls(env, "thread/unsubscribe").length === 1, "the cancelled thread's release");
    const order = readFileSync(env.logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((l) => l.seq !== undefined).sort((x, y) => x.seq - y.seq).map((l) => l.method);
    expect(order.indexOf("test/turnEnded")).toBeGreaterThan(-1);
    expect(order.indexOf("test/turnEnded")).toBeLessThan(order.indexOf("thread/unsubscribe"));
  });

  it("a rejected model change is not persisted", async () => {
    const env = makeEnv();
    await (await boot(env)).codex.handler({ ...codexInput, cwd: env.cwd, model: "mA" }, extra);
    const second = await boot(env);
    const rejected = await second.reply.handler({ ...replyInput, threadId: "t1", model: "m1", effort: "turbo" }, extra);
    expect(rejected.isError).toBe(true);

    expect((await env.store.load("t1"))?.model).toBe("mA");
    const { reply } = await boot(env);
    await reply.handler({ ...replyInput, threadId: "t1" }, extra);
    const resumes = calls(env, "thread/resume");
    expect(resumes[resumes.length - 1].params.model).toBeUndefined();
  });

  it.skipIf(underLeg)("reply after the server is SIGKILLed mid-turn resumes from disk with the stored cwd, approval and sandbox, and no model", async () => {
    const env = makeEnv();
    const connect = async (): Promise<{ client: Client; transport: StdioClientTransport }> => {
      const client = new Client({ name: "binding-test", version: "0.0.0" });
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [distEntry],
        env: {
          ...process.env,
          CODEX_BIN: fakeServerPath,
          FAKE_SCENARIO: "binding-log",
          FAKE_LOG: env.logFile,
          CODEX_MCP_STATE_DIR: env.stateDir,
        },
        stderr: "pipe",
      });
      await client.connect(transport);
      mcpClients.push(client);
      return { client, transport };
    };

    const first = await connect();
    const inFlight = first.client
      .callTool({
        name: "codex",
        arguments: { prompt: "slow hi", model: "mA", "approval-policy": "on-request", sandbox: "workspace-write", cwd: env.cwd },
      })
      .catch(() => undefined);
    await waitFor(() => calls(env, "turn/start").length === 1, "the first turn to be in flight");
    process.kill(first.transport.pid as number, "SIGKILL");
    await inFlight;

    const second = await connect();
    const replied = await second.client.callTool({ name: "codex-reply", arguments: { threadId: "t1", prompt: "again" } });

    expect(replied.isError).toBeFalsy();
    expect(calls(env, "thread/resume")[0].params).toMatchObject({
      threadId: "t1",
      cwd: env.cwd,
      approvalPolicy: "on-request",
      sandbox: "workspace-write",
    });
    expect(calls(env, "thread/resume")[0].params.model).toBeUndefined();
  });
});
