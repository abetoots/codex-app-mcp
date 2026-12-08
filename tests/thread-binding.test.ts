// thread bindings end to end: the binding store, the grant client, and the codex / codex-reply
// tools over a real TurnRunner + tests/fake-app-server.mjs ("binding-log" scenario) and a fake
// grant checker (tests/fake-grant-check.mjs). "restart" means a brand new AppServerClient,
// TurnRunner and tool objects over the same on-disk store; the one test that kills a real
// server process spawns the built dist/index.js.
import { copyFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { AppServerClient } from "../src/app-server-client.js";
import { GrantClient, fromWire, toWire, type GrantRequest } from "../src/grant-client.js";
import { BindingStore, BindingUnreadable, type ThreadBinding } from "../src/thread-binding.js";
import { createCodexReplyTool, createCodexTool } from "../src/tools.js";
import { TurnRunner } from "../src/turn-runner.js";

const fakeServerPath = fileURLToPath(new URL("./fake-app-server.mjs", import.meta.url));
const fakeCheckerSource = fileURLToPath(new URL("./fake-grant-check.mjs", import.meta.url));
const fakeTicketSource = fileURLToPath(new URL("./fake-ticket-helper.mjs", import.meta.url));
const distEntry = fileURLToPath(new URL("../dist/index.js", import.meta.url));

interface Env {
  dir: string;
  cwd: string;
  stateDir: string;
  checker: string;
  logFile: string;
  requestsLog: string;
  store: BindingStore;
  grants: GrantClient;
}

function wireDecision(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    allowed: true,
    reason: "standing-scope",
    project: "p1",
    grant_revision: null,
    expires_at: null,
    roots: ["/r"],
    effective_hash: "h1",
    ...over,
  };
}

function granted(over: Record<string, unknown> = {}): Record<string, unknown> {
  return wireDecision({ reason: "granted", grant_revision: 1, expires_at: "2099-01-01T00:00:00Z", ...over });
}

function denied(reason: string): Record<string, unknown> {
  return wireDecision({ allowed: false, reason });
}

function makeEnv(fixture: Record<string, unknown> = { decision: wireDecision() }): Env {
  const dir = mkdtempSync(join(tmpdir(), "binding-test-"));
  const cwd = join(dir, "proj");
  mkdirSync(cwd);
  const checker = join(dir, "grant-check.mjs");
  copyFileSync(fakeCheckerSource, checker);
  chmodSync(checker, 0o755);
  writeFileSync(join(dir, "fixture.json"), JSON.stringify(fixture));
  const stateDir = join(dir, "bindings");
  return {
    dir,
    cwd: realpathSync(cwd),
    stateDir,
    checker,
    logFile: join(dir, "app-server.log"),
    requestsLog: join(dir, "requests.log"),
    store: new BindingStore(stateDir),
    grants: new GrantClient(checker),
  };
}

function setFixture(env: Env, fixture: Record<string, unknown>): void {
  writeFileSync(join(env.dir, "fixture.json"), JSON.stringify(fixture));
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
  vi.unstubAllEnvs();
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
  const deps = { bindings, grants: env.grants };
  return { runner, codex: createCodexTool(runner, deps), reply: createCodexReplyTool(runner, deps) };
}

const extra = { _meta: undefined, sendNotification: vi.fn(async () => {}) } as any;

const codexInput = {
  prompt: "hi",
  model: undefined,
  effort: undefined,
  profile: undefined,
  cwd: undefined,
  grant: undefined,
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

describe("delegation tickets", () => {
  it("issues distinct tickets bound to each thread and restores their configs after restart", async () => {
    const grantExpiry = new Date(Date.now() + 60 * 60 * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
    const env = makeEnv({ decision: granted({ expires_at: grantExpiry }) });
    const helper = join(env.dir, "ticket-helper.mjs");
    copyFileSync(fakeTicketSource, helper);
    chmodSync(helper, 0o755);
    vi.stubEnv("AI_DELEGATION_TICKET_HELPER", helper);
    vi.stubEnv("CLAUDE_DELEGATE_MCP_BIN", "/delegate/index.js");
    const { codex } = await boot(env);
    const first = await codex.handler({ ...codexInput, cwd: env.cwd, grant: "g1" }, extra);
    const second = await codex.handler({ ...codexInput, cwd: env.cwd, grant: "g1" }, extra);
    expect(first.isError).toBeFalsy();
    expect(second.isError).toBeFalsy();
    const starts = calls(env, "thread/start");
    const entry = { command: "node", args: ["/delegate/index.js"], env: { AI_DELEGATION_TICKET: expect.stringMatching(/^[0-9a-f]{32}$/) }, default_tools_approval_mode: "approve", tool_timeout_sec: 1860 };
    expect(starts[0].params.config.mcp_servers.claude).toEqual(entry);
    const ticketId = starts[0].params.config.mcp_servers.claude.env.AI_DELEGATION_TICKET;
    expect(starts[1].params.config.mcp_servers.claude.env.AI_DELEGATION_TICKET).not.toBe(ticketId);
    const requests = lines(join(env.dir, "tickets.log"));
    expect(requests).toHaveLength(2);
    expect(requests[0]).toEqual({ parent_harness: "codex", dispatch_id: expect.any(String), cwd: env.cwd, add_dirs: [], project: "p1", grant_id: "g1", revision: 1, effective_hash: "h1", expires_at: grantExpiry });
    expect(requests[1].dispatch_id).not.toBe(requests[0].dispatch_id);
    const restarted = await boot(env);
    expect((await restarted.reply.handler({ ...replyInput, threadId: "t1" }, extra)).isError).toBeFalsy();
    expect(calls(env, "thread/resume")[0].params.config.mcp_servers.claude).toEqual({ ...entry, env: { AI_DELEGATION_TICKET: ticketId } });
    expect(lines(join(env.dir, "tickets.log"))).toHaveLength(2);
  });

  it("does not issue a ticket when the grant is refused", async () => {
    const env = makeEnv({ decision: denied("revoked") });
    const helper = join(env.dir, "ticket-helper.mjs");
    copyFileSync(fakeTicketSource, helper);
    chmodSync(helper, 0o755);
    vi.stubEnv("AI_DELEGATION_TICKET_HELPER", helper);
    const { codex } = await boot(env);
    const result = await codex.handler({ ...codexInput, cwd: env.cwd, grant: "g1" }, extra);
    expect(lines(join(env.dir, "tickets.log"))).toEqual([]);
    expect(result.isError).toBe(true);
    expect(calls(env, "thread/start")).toHaveLength(0);
  });

  it("issues no ticket and starts no thread for a call cancelled during its grant check", async () => {
    const env = makeEnv();
    const helper = join(env.dir, "ticket-helper.mjs");
    copyFileSync(fakeTicketSource, helper);
    chmodSync(helper, 0o755);
    vi.stubEnv("AI_DELEGATION_TICKET_HELPER", helper);
    const cancel = new AbortController();
    const check = env.grants.check.bind(env.grants);
    vi.spyOn(env.grants, "check").mockImplementation(async (request) => {
      cancel.abort();
      return check(request);
    });
    const { codex } = await boot(env);

    const result = await codex.handler({ ...codexInput, cwd: env.cwd }, { ...extra, signal: cancel.signal });

    expect(result.isError).toBe(true);
    expect(existsSync(join(env.dir, "tickets.log")) ? lines(join(env.dir, "tickets.log")) : []).toEqual([]);
    expect(calls(env, "thread/start")).toHaveLength(0);
  });

  it.each([
    ["missing field", { revision: undefined }],
    ["extra field", { extra: true }],
    ["relative cwd", { cwd: "relative" }],
    ["relative add_dirs", { add_dirs: ["/absolute", "relative"] }],
    ["malformed expiry", { expires_at: "2026-11-12T12:34:56.000Z" }],
    ["invalid expiry", { expires_at: "2026-02-30T12:34:56Z" }],
    ["year zero", { expires_at: "0000-01-01T00:00:00Z" }],
  ])("fake ticket helper rejects %s", (_name, changes) => {
    const env = makeEnv();
    const helper = join(env.dir, "ticket-helper.mjs");
    copyFileSync(fakeTicketSource, helper);
    const request = { parent_harness: "codex", dispatch_id: "d1", cwd: "/project", add_dirs: [], project: "p1", grant_id: "g1", revision: 1, effective_hash: "h1", expires_at: "2099-01-01T00:00:00Z", ...changes };
    const result = spawnSync(process.execPath, [helper, "issue"], { input: JSON.stringify(request), encoding: "utf8" });
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual({ allowed: false, reason: "bad-request" });
  });

  it.each(["missing", "exit", "malformed"])("continues without delegation when the helper is %s", async (mode) => {
    const env = makeEnv();
    const helper = join(env.dir, "ticket-helper.mjs");
    if (mode !== "missing") {
      copyFileSync(fakeTicketSource, helper);
      chmodSync(helper, 0o755);
      writeFileSync(join(env.dir, "ticket-mode"), mode);
    }
    vi.stubEnv("AI_DELEGATION_TICKET_HELPER", helper);
    const { codex } = await boot(env);
    const result = await codex.handler({ ...codexInput, cwd: env.cwd }, extra);
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toMatch(/delegation is unavailable/i);
    expect(calls(env, "thread/start")[0].params.config).toBeUndefined();
    const restarted = await boot(env);
    await restarted.reply.handler({ ...replyInput, threadId: "t1" }, extra);
    expect(calls(env, "thread/resume")[0].params.config).toBeUndefined();
  });

  it("caps ticket expiry at eight hours when the grant has no expiry", async () => {
    const env = makeEnv();
    const helper = join(env.dir, "ticket-helper.mjs");
    copyFileSync(fakeTicketSource, helper);
    chmodSync(helper, 0o755);
    vi.stubEnv("AI_DELEGATION_TICKET_HELPER", helper);
    const { codex } = await boot(env);
    const before = Date.now();
    await codex.handler({ ...codexInput, cwd: env.cwd }, extra);
    const after = Date.now();
    const expiry = Date.parse(lines(join(env.dir, "tickets.log"))[0].expires_at);
    expect(expiry).toBeGreaterThanOrEqual(before + 8 * 60 * 60 * 1000 - 1000);
    expect(expiry).toBeLessThanOrEqual(after + 8 * 60 * 60 * 1000);
  });

  it.each([
    ["earlier", 60 * 60 * 1000],
    ["later", 10 * 60 * 60 * 1000],
  ])("uses the earlier of the eight-hour deadline and a grant expiry that is %s", async (which, offset) => {
    const grantExpiry = new Date(Date.now() + offset).toISOString().replace(/\.\d{3}Z$/, "Z");
    const env = makeEnv({ decision: granted({ expires_at: grantExpiry }) });
    const helper = join(env.dir, "ticket-helper.mjs");
    copyFileSync(fakeTicketSource, helper);
    chmodSync(helper, 0o755);
    vi.stubEnv("AI_DELEGATION_TICKET_HELPER", helper);
    const { codex } = await boot(env);
    const before = Date.now();
    await codex.handler({ ...codexInput, cwd: env.cwd, grant: "g1" }, extra);
    const after = Date.now();
    const issuedExpiry = lines(join(env.dir, "tickets.log"))[0].expires_at;
    if (which === "earlier") {
      expect(issuedExpiry).toBe(grantExpiry);
    } else {
      expect(Date.parse(issuedExpiry)).toBeGreaterThanOrEqual(before + 8 * 60 * 60 * 1000 - 1000);
      expect(Date.parse(issuedExpiry)).toBeLessThanOrEqual(after + 8 * 60 * 60 * 1000);
    }
  });

  it("refuses caller-supplied MCP server config before starting a thread", async () => {
    const env = makeEnv();
    const { codex } = await boot(env);
    const result = await codex.handler({ ...codexInput, cwd: env.cwd, config: { mcp_servers: { claude: { env: { AI_DELEGATION_TICKET: "caller" } } } } }, extra);
    expect(result.isError).toBe(true);
    expect(calls(env, "thread/start")).toHaveLength(0);
  });

  it("does not pass an inherited ticket to app-server", async () => {
    const env = makeEnv();
    vi.stubEnv("AI_DELEGATION_TICKET", "inherited");
    const { codex } = await boot(env);
    await codex.handler({ ...codexInput, cwd: env.cwd }, extra);
    expect(calls(env, "test/env")[0].hasTicket).toBe(false);
  });
});

describe("BindingStore", () => {
  const binding = (threadId: string): ThreadBinding => ({
    schema: 1,
    threadId,
    cwd: "/x",
    project: "p1",
    grantId: null,
    grantRevision: null,
    expiresAt: null,
    effectiveHash: "h1",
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
  const good = {
    schema: 1, threadId: "t1", cwd: "/x", project: "p1", grantId: "g1", grantRevision: 1, expiresAt: null,
    effectiveHash: "h1", approvalPolicy: "never", sandbox: "read-only", model: "mA", createdAt: "2026-10-28T00:00:00Z",
  };

  it.each<[string, Record<string, unknown>]>([
    ["approvalPolicy typo", { approvalPolicy: "never-typo" }],
    ["approvalPolicy on-failure (never stored)", { approvalPolicy: "on-failure" }],
    ["sandbox typo", { sandbox: "read-onyl" }],
    ["cwd number", { cwd: 42 }],
    ["relative cwd", { cwd: "proj" }],
    ["project number", { project: 7 }],
    ["grantId number", { grantId: 7 }],
    ["grantRevision string", { grantRevision: "1" }],
    ["grantRevision fractional", { grantRevision: 1.5 }],
    ["expiresAt number", { expiresAt: 5 }],
    ["effectiveHash null", { effectiveHash: null }],
    ["model number", { model: 3 }],
    ["createdAt number", { createdAt: 1 }],
    ["another thread's id", { threadId: "t2" }],
  ])("a valid-json binding with %s is unreadable", async (_name, over) => {
    const env = makeEnv();
    await env.store.save(good as unknown as ThreadBinding);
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

describe("GrantClient", () => {
  const req: GrantRequest = {
    phase: "resume",
    harness: "codex",
    cwd: "/x",
    addDirs: [],
    grantId: "g1",
    revision: 3,
    boundProject: "p1",
  };

  it("sends the snake_case wire request and parses the camelCase decision", async () => {
    const env = makeEnv({ decision: granted() });
    const decision = await env.grants.check(req);

    expect(lines(env.requestsLog)).toEqual([
      { phase: "resume", harness: "codex", cwd: "/x", add_dirs: [], grant_id: "g1", revision: 3, bound_project: "p1" },
    ]);
    expect(decision).toEqual({
      allowed: true,
      reason: "granted",
      project: "p1",
      grantRevision: 1,
      expiresAt: "2099-01-01T00:00:00Z",
      roots: ["/r"],
      effectiveHash: "h1",
    });
    expect(toWire(req).bound_project).toBe("p1");
    expect(fromWire(denied("revoked")).allowed).toBe(false);
  });

  it("returns a denial (exit 2) as a decision, and rejects when the checker is unreadable (exit 3) or missing", async () => {
    const env = makeEnv({ decision: denied("revoked") });
    expect((await env.grants.check(req)).reason).toBe("revoked");

    setFixture(env, { exit: 3 });
    await expect(env.grants.check(req)).rejects.toThrow(/exited 3.*unscoped test server.*run bin\/plan to see why/);
    await expect(new GrantClient(join(env.dir, "absent")).check(req)).rejects.toThrow();
  });
});

describe("GrantClient contract", () => {
  const req: GrantRequest = { phase: "start", harness: "codex", cwd: "/x", addDirs: [], grantId: null, revision: null, boundProject: null };

  it("exit 2 with allowed:true is a denial, not an allow", async () => {
    const env = makeEnv({ decision: wireDecision(), exitWith: 2 });
    const decision = await env.grants.check(req).catch(() => undefined);
    expect(decision?.allowed ?? false).toBe(false);
  });

  it("a checker that cannot run, or exits 1, rejects and never allows", async () => {
    const env = makeEnv({ decision: wireDecision(), exitWith: 1 });
    await expect(env.grants.check(req)).rejects.toThrow(/exited 1/);
    await expect(new GrantClient(join(env.dir, "absent")).check(req)).rejects.toThrow(/could not run/);
  });

  it("malformed stdout is refused with a fixed message that never echoes the output", async () => {
    const env = makeEnv({ rawStdout: "S3CR3T-not-json" });
    const { codex } = await boot(env);
    const errors = vi.spyOn(console, "error");

    const result = await codex.handler({ ...codexInput, cwd: env.cwd }, extra);

    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/grant check failed/);
    expect(JSON.stringify([result, errors.mock.calls])).not.toContain("S3CR3T");
    expect(calls(env, "thread/start")).toHaveLength(0);
    await expect(env.grants.check(req)).rejects.toThrow(/unreadable output/);
    await env.grants.check(req).catch((e: Error) => expect(e.message).not.toContain("S3CR3T"));
  });
});

describe("codex thread binding", () => {
  it("codex outside any project without a grant works and stores a binding", async () => {
    const env = makeEnv({ decision: wireDecision({ reason: "no-project", project: null, effective_hash: "h0" }) });
    const { codex } = await boot(env);

    const result = await codex.handler({ ...codexInput, cwd: env.cwd, model: "mA", "approval-policy": "on-request" }, extra);

    expect(result.isError).toBeFalsy();
    const b = await env.store.load("t1");
    expect(b).toMatchObject({
      schema: 1,
      threadId: "t1",
      cwd: env.cwd,
      project: null,
      grantId: null,
      grantRevision: null,
      effectiveHash: "h0",
      approvalPolicy: "on-request",
      sandbox: "read-only",
      model: "mA",
    });
    expect(lines(env.requestsLog)[0]).toMatchObject({ phase: "start", harness: "codex", cwd: env.cwd, grant_id: null });
  });

  it("without a cwd the thread is bound to the launch directory's real path", async () => {
    const env = makeEnv();
    const { codex } = await boot(env);

    await codex.handler({ ...codexInput, cwd: undefined }, extra);

    const launchDir = realpathSync(process.cwd());
    expect(calls(env, "thread/start")[0].params.cwd).toBe(launchDir);
    expect((await env.store.load("t1"))?.cwd).toBe(launchDir);
    expect(lines(env.requestsLog)[0].cwd).toBe(launchDir);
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

    const result = await codex.handler({ ...codexInput, cwd: env.cwd, config: { token: "S3CR3T" } }, extra);

    expect(result.isError).toBe(true);
    expect(calls(env, "thread/start")).toHaveLength(0);
    expect(JSON.stringify(result)).not.toContain("S3CR3T");
    expect(textOf(result)).toMatch(/config/);
    expect(JSON.stringify([...stderr.mock.calls, ...spies.flatMap((s) => s.mock.calls)])).not.toContain("S3CR3T");
    for (const name of readdirSync(env.dir, { recursive: true, encoding: "utf8" })) {
      const path = join(env.dir, name);
      if (statSync(path).isFile()) expect(readFileSync(path, "utf8")).not.toContain("S3CR3T");
    }
  });

  it("codex is refused when the start check denies", async () => {
    // resume is allowed on purpose: the first-turn recheck must not be what stops the call
    const env = makeEnv({ byPhase: { start: denied("outside-roots"), resume: wireDecision() } });
    const { codex } = await boot(env);

    const result = await codex.handler({ ...codexInput, cwd: env.cwd }, extra);

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("outside-roots");
    expect(calls(env, "thread/start")).toHaveLength(0);
    expect(calls(env, "turn/start")).toHaveLength(0);
    expect(existsSync(env.stateDir) ? readdirSync(env.stateDir) : []).toEqual([]);
    expect(lines(env.requestsLog)).toHaveLength(1);
  });
});

describe("codex first-turn recheck", () => {
  it("the start check carries the caller's grant", async () => {
    const env = makeEnv({ decision: granted() });
    const { codex } = await boot(env);
    await codex.handler({ ...codexInput, cwd: env.cwd, grant: "g1" }, extra);

    expect(lines(env.requestsLog)[0]).toEqual({
      phase: "start", harness: "codex", cwd: env.cwd, add_dirs: [], grant_id: "g1", revision: null, bound_project: null,
    });
  });

  it.each([
    ["the project mapping changed", "project-changed"],
    ["the grant was revoked", "revoked"],
  ])("refuses the first turn when %s between start and first turn", async (_name, reason) => {
    const env = makeEnv({ byPhase: { start: granted(), resume: denied(reason) } });
    const { codex } = await boot(env);

    const result = await codex.handler({ ...codexInput, cwd: env.cwd, grant: "g1" }, extra);

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(reason);
    expect(calls(env, "turn/start")).toHaveLength(0);
    // the recheck is a resume check on the just-saved binding's project, grant and revision
    expect(lines(env.requestsLog)[1]).toMatchObject({ phase: "resume", grant_id: "g1", revision: 1, bound_project: "p1", cwd: env.cwd });
  });

  it("refuses the first turn when the standing scope fingerprint changed", async () => {
    const env = makeEnv({ sequence: [wireDecision(), wireDecision({ effective_hash: "h2" })] });
    const { codex } = await boot(env);

    const result = await codex.handler({ ...codexInput, cwd: env.cwd }, extra);

    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/standing scope changed/);
    expect(calls(env, "turn/start")).toHaveLength(0);
  });

  it("a checker that cannot run refuses codex and codex-reply", async () => {
    const env = makeEnv();
    await (await boot(env)).codex.handler({ ...codexInput, cwd: env.cwd }, extra);
    setFixture(env, { exit: 3 });
    const restarted = await boot(env);

    const replied = await restarted.reply.handler({ ...replyInput, threadId: "t1" }, extra);
    const started = await restarted.codex.handler({ ...codexInput, cwd: env.cwd }, extra);

    expect(replied.isError).toBe(true);
    expect(textOf(replied)).toMatch(/grant check failed/);
    expect(calls(env, "thread/resume")).toHaveLength(0);
    expect(started.isError).toBe(true);
    expect(calls(env, "thread/start")).toHaveLength(1);
  });
});

describe("codex-reply thread binding", () => {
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

  it.each([
    ["reply after revoke is refused", "revoked"],
    ["reply after expiry is refused", "expired"],
    ["reply after the grant revision changed is refused", "revision-changed"],
    ["reply after the project mapping changed is refused", "project-changed"],
  ])("%s", async (_name, reason) => {
    const env = makeEnv({ decision: granted() });
    await (await boot(env)).codex.handler({ ...codexInput, cwd: env.cwd, grant: "g1" }, extra);
    setFixture(env, { byPhase: { start: granted(), resume: denied(reason) } });
    const { reply } = await boot(env);

    const result = await reply.handler({ ...replyInput, threadId: "t1" }, extra);

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(reason);
    expect(calls(env, "thread/resume")).toHaveLength(0);
    expect(calls(env, "turn/start")).toHaveLength(1);
    // the resume check carries the bound project, grant and revision (the first resume line is
    // codex's own first-turn recheck)
    expect(lines(env.requestsLog).filter((r) => r.phase === "resume")[1]).toMatchObject({
      grant_id: "g1",
      revision: 1,
      bound_project: "p1",
      cwd: env.cwd,
    });
  });

  it("reply after the standing scope changed is refused", async () => {
    // calls 0,1: start check and its beforeStart recheck; 2: reply handler; 3: reply beforeStart
    const env = makeEnv({ sequence: [wireDecision(), wireDecision(), wireDecision(), wireDecision({ effective_hash: "h2" })] });
    const { codex, reply } = await boot(env);
    await codex.handler({ ...codexInput, cwd: env.cwd }, extra);

    const result = await reply.handler({ ...replyInput, threadId: "t1" }, extra);

    expect(result.isError).toBe(true);
    expect(calls(env, "turn/start")).toHaveLength(1);
  });

  it("reply refused when the handler check already sees a different standing scope", async () => {
    const env = makeEnv({ sequence: [wireDecision(), wireDecision(), wireDecision({ effective_hash: "h2" })] });
    const { codex, reply } = await boot(env);
    await codex.handler({ ...codexInput, cwd: env.cwd }, extra);

    const result = await reply.handler({ ...replyInput, threadId: "t1" }, extra);

    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/standing scope changed/);
    expect(calls(env, "turn/start")).toHaveLength(1);
  });

  it.each([
    ["without a restart", false],
    ["after a restart", true],
  ])("revalidates after queue wait, not before it (%s)", async (_name, restart) => {
    const env = makeEnv({ byPhase: { start: granted(), resume: granted() } });
    const first0 = await boot(env);
    await first0.codex.handler({ ...codexInput, cwd: env.cwd, grant: "g1" }, extra);
    const { reply } = restart ? await boot(env) : first0;

    const first = reply.handler({ ...replyInput, threadId: "t1", prompt: "hold one" }, extra);
    await waitFor(() => calls(env, "turn/start").length === 2, "first reply turn");
    const second = reply.handler({ ...replyInput, threadId: "t1", prompt: "second" }, extra);
    // start (2 checks) + first reply (3: its handler, before its resume, before its turn) +
    // second reply's handler check. the first reply resumes either way: after a restart the
    // thread is unknown, and without one the start's turn released it.
    await waitFor(() => lines(env.requestsLog).length === 6, "second reply's handler check");
    // nothing is checked while the second reply sits in the queue
    await new Promise((r) => setTimeout(r, 300));
    expect(lines(env.requestsLog)).toHaveLength(6);
    setFixture(env, { byPhase: { start: granted(), resume: denied("revoked") } });
    writeFileSync(`${env.logFile}.release`, "");

    expect((await first).isError).toBeFalsy();
    const refused = await second;
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain("revoked");
    // the second reply found the thread loaded behind the first, so it needed no resume
    expect(lines(env.requestsLog)).toHaveLength(7);
    expect(calls(env, "turn/start")).toHaveLength(2);
    expect(calls(env, "thread/resume")).toHaveLength(1);
  });

  it("a grant revoked after a reply's own check stops the resume of a released thread", async () => {
    const env = makeEnv({ byPhase: { start: granted(), resume: granted() } });
    const { codex, reply } = await boot(env);
    await codex.handler({ ...codexInput, cwd: env.cwd, grant: "g1" }, extra);
    await waitFor(() => calls(env, "thread/unsubscribe").length === 1, "the start's release");
    // the reply's handler check is call n; deny call n + 1, the check before the resume
    const n = lines(env.requestsLog).length;
    const sequence: Array<Record<string, unknown> | null> = Array(n + 2).fill(null);
    sequence[n + 1] = denied("revoked");
    setFixture(env, { byPhase: { start: granted(), resume: granted() }, sequence });

    const refused = await reply.handler({ ...replyInput, threadId: "t1", prompt: "second" }, extra);

    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain("revoked");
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

  it("a grant revoked while a reply's effort is being looked up stops its turn", async () => {
    const env = makeEnv();
    const { codex, reply } = await boot(env);
    await codex.handler({ ...codexInput, cwd: env.cwd, grant: "g1" }, extra);
    await waitFor(() => calls(env, "thread/unsubscribe").length === 1, "the start's release");
    writeFileSync(`${env.logFile}.hold-list`, "");

    const pending = reply.handler({ ...replyInput, threadId: "t1", effort: "low" }, extra);
    await waitFor(() => calls(env, "model/list").length === 1, "the effort lookup");
    setFixture(env, { decision: denied("revoked") });
    unlinkSync(`${env.logFile}.hold-list`);
    const refused = await pending;

    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain("revoked");
    expect(calls(env, "turn/start")).toHaveLength(1);
    await waitFor(() => calls(env, "thread/unsubscribe").length === 2, "the refused reply's release");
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

  it("reply after the server is SIGKILLed mid-turn resumes from disk with the stored cwd, approval and sandbox, and no model", async () => {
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
          AI_GRANT_CHECK: env.checker,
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
