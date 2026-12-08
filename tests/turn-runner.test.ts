import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AppServerClient } from "../src/app-server-client.js";
import { SERVER_REQUESTS } from "../src/protocol.js";
import { TurnRunner, type ThreadSettings } from "../src/turn-runner.js";
import { serverRequestResponses } from "./fixtures/app-server.js";

const fakeServerPath = fileURLToPath(new URL("./fake-app-server.mjs", import.meta.url));

function makeClient(scenario: string, env: Record<string, string> = {}): AppServerClient {
  return new AppServerClient({
    command: process.execPath,
    args: [fakeServerPath],
    env: { ...process.env, FAKE_SCENARIO: scenario, ...env },
  });
}

// agent messages for the scripted-items scenario, by phase
type Item = { text: string; phase?: string };
const final = (text: string): Item => ({ phase: "final_answer", text });
const partial = (text: string): Item => ({ phase: "partial_answer", text });
const commentary = (text: string): Item => ({ phase: "commentary", text });
const unphased = (text: string): Item => ({ text });

const clients: AppServerClient[] = [];
function tracked(scenario: string, env: Record<string, string> = {}): AppServerClient {
  const client = makeClient(scenario, env);
  clients.push(client);
  return client;
}

async function makeRunner(scenario: string, env: Record<string, string> = {}): Promise<TurnRunner> {
  const client = tracked(scenario, env);
  await client.initialize();
  return new TurnRunner(client);
}

// resolves with the params of the next notification for `method`
function waitForNotification(client: AppServerClient, method: string): Promise<unknown> {
  return new Promise((resolve) => {
    const unsubscribe = client.on(method, (params) => {
      unsubscribe();
      resolve(params);
    });
  });
}

// races a promise against a manual timeout, so a bug that makes something hang fails with a
// clear message instead of the whole suite timing out
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)),
  ]);
}

const readOnlySettings: ThreadSettings = { approvalPolicy: "never", sandbox: "read-only", cwd: "/tmp/x" };

afterEach(() => {
  for (const client of clients.splice(0)) client.close();
});

describe("TurnRunner happy path", () => {
  it("startThread then runTurn returns the completed turn's final answer", async () => {
    const runner = await makeRunner("happy");

    const { threadId } = await runner.startThread(readOnlySettings);
    expect(threadId).toBe("t1");

    const result = await runner.runTurn(threadId, "hi");

    expect(result).toEqual({
      threadId: "t1",
      turnId: "u1",
      status: "completed",
      text: "pong",
      declinedRequests: [],
      upstreamErrors: [],
    });
  });
});

describe("final-answer selection", () => {
  it("uses the last agentMessage item whose phase is final_answer, not a concatenation", async () => {
    const runner = await makeRunner("two-messages");
    const { threadId } = await runner.startThread(readOnlySettings);

    const result = await runner.runTurn(threadId, "hi");

    expect(result.status).toBe("completed");
    expect(result.text).toBe("final");
  });

  it("falls back to joining every agentMessage item's text when none is final_answer", async () => {
    const runner = await makeRunner("two-messages-no-final");
    const { threadId } = await runner.startThread(readOnlySettings);

    const result = await runner.runTurn(threadId, "hi");

    expect(result.status).toBe("completed");
    expect(result.text).toBe("draft1\n\ndraft2");
  });


  it.each<[string, Item[], string, boolean]>([
    ["no messages", [], "", false],
    ["two real finals: the last one wins", [final("first"), final("second")], "second", false],
    ["a real final then an empty final (upstream #57518)", [final("answer"), final("")], "answer", false],
    ["a real final then a whitespace-only final", [final("answer"), final(" \n ")], "answer", false],
    ["a final's own whitespace kept as sent", [final("  answer \n")], "  answer \n", false],
    ["an unphased draft then a final", [unphased("draft"), final("answer")], "answer", false],
    ["commentary only", [commentary("Checking now")], "", false],
    ["commentary then an unphased message", [commentary("Checking now"), unphased("answer")], "answer", false],
    ["only whitespace-only finals", [final("  ")], "", false],
    ["unphased messages, whitespace-only ones skipped", [unphased("a"), unphased(" "), unphased("b")], "a\n\nb", false],
    ["a partial answer only", [partial("maybe")], "maybe", true],
    ["commentary then two partial answers", [commentary("Checking"), partial("p1"), partial("p2")], "p1\n\np2", true],
    ["a partial answer then a final", [partial("maybe"), final("answer")], "answer", false],
    ["an empty final then a partial answer", [final(""), partial("maybe")], "maybe", true],
    [
      "omitted and null phases count as unknown, joined with partial answers in arrival order",
      [unphased("a"), { phase: null as unknown as string, text: "b" }, commentary("skip"), partial("c")],
      "a\n\nb\n\nc",
      true,
    ],
  ])("%s", async (_label, items, text, isPartial) => {
    const runner = await makeRunner("scripted-items", { FAKE_ITEMS: JSON.stringify(items) });
    const { threadId } = await runner.startThread(readOnlySettings);

    const result = await runner.runTurn(threadId, "hi");

    expect(result.status).toBe("completed");
    expect(result.text).toBe(text);
    expect(result.partial === true).toBe(isPartial);
  });

  it("an interrupted turn keeps its partial answer text, flagged partial, and drops commentary", async () => {
    const items = [commentary("Checking"), partial("half done")];
    const runner = await makeRunner("scripted-items", { FAKE_ITEMS: JSON.stringify(items), FAKE_TURN_STATUS: "interrupted" });
    const { threadId } = await runner.startThread(readOnlySettings);

    const result = await runner.runTurn(threadId, "hi");

    expect(result).toMatchObject({ status: "interrupted", text: "half done", partial: true });
  });
});

// a cancelled MCP request (its extra.signal) must not leave work running for a caller that has
// moved on: cancelled before its turn starts, the turn is never sent; cancelled while running, it
// is interrupted as the deadline would
describe("a cancelled turn", () => {
  type Line = { method: string; params: Record<string, any>; seq: number };
  const newLog = (): string => join(mkdtempSync(join(tmpdir(), "turn-runner-cancel-")), "app-server.log");
  const logged = (logFile: string): Line[] =>
    existsSync(logFile)
      ? readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Line).filter((l) => l.seq !== undefined).sort((x, y) => x.seq - y.seq)
      : [];
  const prompts = (logFile: string): string[] => logged(logFile).filter((l) => l.method === "turn/start").map((l) => l.params.input[0].text);

  it("cancelled while queued behind another turn, is never sent", async () => {
    const logFile = newLog();
    const runner = await makeRunner("binding-log", { FAKE_LOG: logFile });
    const { threadId } = await runner.startThread(readOnlySettings);
    const first = runner.runTurn(threadId, "slow a");
    const cancel = new AbortController();
    const queued = runner.runTurn(threadId, "never sent", { signal: cancel.signal });

    cancel.abort();

    await expect(queued).rejects.toThrow("cancelled by the caller");
    expect((await first).text).toBe("slow a");
    await new Promise((r) => setTimeout(r, 150));
    expect(prompts(logFile)).toEqual(["slow a"]);
  });

  it("cancelled while queued on a released thread, doesn't resume it", async () => {
    const logFile = newLog();
    const runner = await makeRunner("binding-log", { FAKE_LOG: logFile });
    const { threadId } = await runner.startThread(readOnlySettings);
    await runner.runTurn(threadId, "a");
    await vi.waitFor(() => expect(logged(logFile).map((l) => l.method)).toContain("thread/unsubscribe"), { timeout: 2000 });
    const cancel = new AbortController();
    cancel.abort();

    await expect(runner.runTurn(threadId, "never sent", { signal: cancel.signal })).rejects.toThrow("cancelled by the caller");

    await new Promise((r) => setTimeout(r, 150));
    expect(logged(logFile).map((l) => l.method)).not.toContain("thread/resume");
  });

  it("cancelled during its check before the resume, doesn't resume", async () => {
    const logFile = newLog();
    const runner = await makeRunner("binding-log", { FAKE_LOG: logFile });
    const { threadId } = await runner.startThread(readOnlySettings);
    await runner.runTurn(threadId, "a");
    await vi.waitFor(() => expect(logged(logFile).map((l) => l.method)).toContain("thread/unsubscribe"), { timeout: 2000 });
    const cancel = new AbortController();

    const call = runner.runTurn(threadId, "never sent", { signal: cancel.signal, beforeResume: async () => cancel.abort() });

    await expect(call).rejects.toThrow("cancelled by the caller");
    await new Promise((r) => setTimeout(r, 150));
    expect(logged(logFile).map((l) => l.method)).not.toContain("thread/resume");
  });

  it("cancelled while its resume is in flight, runs no checks and sends no turn", async () => {
    const logFile = newLog();
    const client = tracked("binding-log", { FAKE_LOG: logFile });
    await client.initialize();
    const runner = new TurnRunner(client);
    const { threadId } = await runner.startThread(readOnlySettings);
    await runner.runTurn(threadId, "a");
    await vi.waitFor(() => expect(logged(logFile).map((l) => l.method)).toContain("thread/unsubscribe"), { timeout: 2000 });
    const cancel = new AbortController();
    const request = client.request.bind(client);
    vi.spyOn(client, "request").mockImplementation((method, params, onSettled) => {
      const sent = request(method, params, onSettled);
      // the cancel lands as the resume's reply arrives
      if (method === "thread/resume") void sent.then(() => cancel.abort());
      return sent;
    });
    const beforeStart = vi.fn(async () => {});

    await expect(runner.runTurn(threadId, "never sent", { signal: cancel.signal, beforeStart })).rejects.toThrow("cancelled by the caller");

    expect(beforeStart).not.toHaveBeenCalled();
    expect(prompts(logFile)).toEqual(["a"]);
  });

  it("cancelled during the resume retry delay, runs no second check and no second resume", async () => {
    const logFile = newLog();
    const client = tracked("binding-log", { FAKE_LOG: logFile, FAKE_RESUME_FAILS: "1" });
    await client.initialize();
    const runner = new TurnRunner(client, { resumeRetryMs: 50 });
    const { threadId } = await runner.startThread(readOnlySettings);
    await runner.runTurn(threadId, "a");
    await vi.waitFor(() => expect(logged(logFile).map((l) => l.method)).toContain("thread/unsubscribe"), { timeout: 2000 });
    const cancel = new AbortController();
    const request = client.request.bind(client);
    vi.spyOn(client, "request").mockImplementation((method, params, onSettled) => {
      const sent = request(method, params, onSettled);
      // the cancel lands as the first resume fails
      if (method === "thread/resume") void sent.catch(() => cancel.abort());
      return sent;
    });
    const beforeResume = vi.fn(async () => {});

    await expect(runner.runTurn(threadId, "never sent", { signal: cancel.signal, beforeResume })).rejects.toThrow("cancelled by the caller");

    expect(beforeResume).toHaveBeenCalledTimes(1);
    expect(logged(logFile).filter((l) => l.method === "thread/resume")).toHaveLength(1);
  });

  it("an effort lookup cancelled during its thread/read sends no model/list", async () => {
    const logFile = newLog();
    const client = tracked("binding-log", { FAKE_LOG: logFile });
    await client.initialize();
    const runner = new TurnRunner(client);
    const { threadId } = await runner.startThread(readOnlySettings);
    const cancel = new AbortController();
    const request = client.request.bind(client);
    vi.spyOn(client, "request").mockImplementation((method, params, onSettled) => {
      const sent = request(method, params, onSettled);
      if (method === "thread/read") void sent.then(() => cancel.abort());
      return sent;
    });

    expect(await runner.supportedEfforts({ threadId }, cancel.signal)).toBeUndefined();

    await new Promise((r) => setTimeout(r, 100));
    expect(logged(logFile).map((l) => l.method)).not.toContain("model/list");
  });

  it("cancelled during its checks before turn/start, is never sent", async () => {
    const logFile = newLog();
    const runner = await makeRunner("binding-log", { FAKE_LOG: logFile });
    const { threadId } = await runner.startThread(readOnlySettings);
    const cancel = new AbortController();

    const call = runner.runTurn(threadId, "never sent", { signal: cancel.signal, beforeStart: async () => cancel.abort() });

    await expect(call).rejects.toThrow("cancelled by the caller");
    await new Promise((r) => setTimeout(r, 150));
    expect(prompts(logFile)).toEqual([]);
  });

  it("cancelled while running, is interrupted and reported as cancelled", async () => {
    const logFile = newLog();
    const runner = await makeRunner("binding-log", { FAKE_LOG: logFile });
    const { threadId } = await runner.startThread(readOnlySettings);
    const cancel = new AbortController();
    const running = runner.runTurn(threadId, "hold", { signal: cancel.signal });
    await vi.waitFor(() => expect(prompts(logFile)).toEqual(["hold"]), { timeout: 2000 });

    cancel.abort();

    expect(await withTimeout(running, 2000, "cancelled turn")).toMatchObject({ status: "interrupted", turnId: "u1", errorText: "turn was cancelled by the caller" });
    writeFileSync(`${logFile}.release`, "");
    await vi.waitFor(() => expect(logged(logFile).find((l) => l.method === "turn/interrupt")?.params).toEqual({ threadId, turnId: "u1" }), { timeout: 2000 });
  });

  it("cancelled while held behind a late acknowledgement, is never sent once the hold clears", async () => {
    const logFile = newLog();
    const runner = await makeRunner("binding-log", { FAKE_LOG: logFile });
    const { threadId } = await runner.startThread(readOnlySettings);
    await runner.runTurn(threadId, "noack-run", { timeoutMs: 100 });
    const cancel = new AbortController();
    const queued = runner.runTurn(threadId, "never sent", { signal: cancel.signal });
    queued.catch(() => undefined);

    cancel.abort();
    writeFileSync(`${logFile}.ack`, "");

    await expect(queued).rejects.toThrow("cancelled by the caller");
    await vi.waitFor(() => expect(logged(logFile).map((l) => l.method)).toContain("test/turnEnded"), { timeout: 2000 });
    await new Promise((r) => setTimeout(r, 150));
    expect(prompts(logFile)).toEqual(["noack-run"]);
  });
});

// item 6 of the 2026-12-07 reground: a turn that ends badly keeps what Codex had already
// answered, and the reason upstream gave; "after timeout" is only ever the local deadline's
describe("a turn that ends interrupted or failed", () => {
  it.each([
    ["interrupted, with an upstream error", "interrupted", "rate limited", [final("half")], "half", "rate limited"],
    ["interrupted, with no upstream error", "interrupted", undefined, [final("half")], "half", "turn was interrupted"],
    ["failed, after a final answer", "failed", "boom", [commentary("skip"), final("done so far")], "done so far", "boom"],
    ["failed, after a partial answer", "failed", "boom", [partial("maybe")], "maybe", "boom"],
    ["failed, with no answer and no upstream error", "failed", undefined, [commentary("skip")], "", "turn failed"],
    ["failed, with an empty upstream message", "failed", "", [], "", "turn failed"],
  ] as const)("%s", async (_label, status, error, items, text, errorText) => {
    const env: Record<string, string> = { FAKE_ITEMS: JSON.stringify(items), FAKE_TURN_STATUS: status };
    if (error !== undefined) env.FAKE_TURN_ERROR = error;
    const runner = await makeRunner("scripted-items", env);
    const { threadId } = await runner.startThread(readOnlySettings);

    const result = await runner.runTurn(threadId, "hi");

    expect(result).toMatchObject({ status, text, errorText });
    expect(result.partial === true).toBe(items.some((i) => i.phase === "partial_answer"));
  });

  it("the local deadline sets no errorText of its own, so the timeout wording stays the tool layer's", async () => {
    const runner = await makeRunner("binding-log", { FAKE_LOG: join(mkdtempSync(join(tmpdir(), "turn-runner-ack-")), "log") });
    const { threadId } = await runner.startThread(readOnlySettings);

    const result = await runner.runTurn(threadId, "noack", { timeoutMs: 100 });

    expect(result.status).toBe("interrupted");
    expect(result.errorText).toBeUndefined();
  });
});

describe("approval/permission/user-input/elicitation table", () => {
  const cases: Array<[string, string]> = [
    [SERVER_REQUESTS.commandExecutionApproval, "item/commandExecution/requestApproval"],
    [SERVER_REQUESTS.fileChangeApproval, "item/fileChange/requestApproval"],
    [SERVER_REQUESTS.permissionsApproval, "item/permissions/requestApproval"],
    [SERVER_REQUESTS.execCommandApproval, "execCommandApproval"],
    [SERVER_REQUESTS.applyPatchApproval, "applyPatchApproval"],
    [SERVER_REQUESTS.toolRequestUserInput, "item/tool/requestUserInput"],
    [SERVER_REQUESTS.mcpServerElicitation, "mcpServer/elicitation/request"],
  ];

  for (const [method] of cases) {
    it(`declines ${method} with the exact fixture response and records it`, async () => {
      const client = tracked("approval-request", { FAKE_APPROVAL_METHOD: method });
      await client.initialize();
      const runner = new TurnRunner(client);
      const { threadId } = await runner.startThread(readOnlySettings);

      // the fake server echoes back whatever TurnRunner actually sent as the response to its
      // server-initiated request, so this proves (at runtime, not by static import) that
      // TurnRunner sent exactly the schema-shaped decline tests/protocol.test.ts validates
      const echo = waitForNotification(client, "test/echo") as Promise<{
        receivedResult: unknown;
        receivedError: unknown;
      }>;
      const result = await runner.runTurn(threadId, "hi");
      const echoed = await echo;

      const fixture = serverRequestResponses[method as keyof typeof serverRequestResponses];
      expect(result.status).toBe("completed");
      expect(result.declinedRequests).toEqual([method]);
      expect(echoed.receivedError).toBeNull();
      expect(echoed.receivedResult).toEqual(fixture.response);
    });
  }

  it("does not recognize/decline an unknown server request -- AppServerClient handles it", async () => {
    const client = tracked("unknown-server-request");
    await client.initialize();
    const runner = new TurnRunner(client);
    const { threadId } = await runner.startThread(readOnlySettings);

    const echo = waitForNotification(client, "test/echo");
    const result = await runner.runTurn(threadId, "hi");
    const echoed = (await echo) as { receivedError: { code: number } };

    expect(echoed.receivedError).toMatchObject({ code: -32601 });
    expect(result.declinedRequests).toEqual([]);
  });
});

describe("failed turns", () => {
  it("resolves (does not reject) with status failed and errorText from turn.error.message", async () => {
    const runner = await makeRunner("failed-turn");
    const { threadId } = await runner.startThread(readOnlySettings);

    const result = await runner.runTurn(threadId, "hi");

    expect(result).toEqual({
      threadId,
      turnId: "u1",
      status: "failed",
      text: "",
      errorText: "boom",
      declinedRequests: [],
      upstreamErrors: [],
    });
  });
});

describe("turn/start rpc error", () => {
  it("rejects runTurn (no turnId exists to build a TurnResult around)", async () => {
    const runner = await makeRunner("turn-start-error");
    const { threadId } = await runner.startThread(readOnlySettings);

    await expect(runner.runTurn(threadId, "hi")).rejects.toMatchObject({
      name: "AppServerRpcError",
      message: "turn start failed",
    });
  });
});

describe("retryable error notification", () => {
  it("does not treat a willRetry:true error notification as failure", async () => {
    const runner = await makeRunner("retryable-error");
    const { threadId } = await runner.startThread(readOnlySettings);

    const result = await runner.runTurn(threadId, "hi");

    expect(result.status).toBe("completed");
    expect(result.text).toBe("pong");
  });
});

describe("upstream error notifications are captured, not discarded", () => {
  it("surfaces a usageLimitExceeded error notification on an otherwise-empty completed turn", async () => {
    const runner = await makeRunner("usage-limit-then-empty");
    const { threadId } = await runner.startThread(readOnlySettings);

    const result = await runner.runTurn(threadId, "hi");

    // the turn genuinely reports status:"completed" with no text -- this is not treated as a
    // TurnRunner-level failure (that judgment call belongs to tools.ts, per isEmptyCompletion);
    // what TurnRunner must not do is silently drop the one real diagnostic app-server sent.
    expect(result.status).toBe("completed");
    expect(result.text).toBe("");
    expect(result.upstreamErrors).toEqual([
      { message: "You've hit your usage limit.", code: "usageLimitExceeded" },
    ]);
  });

  it("also captures a non-fatal retryable error notification (willRetry:true) as an upstreamError, without treating it as failure", async () => {
    const runner = await makeRunner("retryable-error");
    const { threadId } = await runner.startThread(readOnlySettings);

    const result = await runner.runTurn(threadId, "hi");

    expect(result.status).toBe("completed");
    expect(result.text).toBe("pong");
    expect(result.upstreamErrors).toEqual([{ message: "hiccup, retrying", code: undefined }]);
  });
});

describe("timeout", () => {
  it("sends turn/interrupt and resolves with status interrupted well within the timeout window", async () => {
    const runner = await makeRunner("hangs");
    const { threadId } = await runner.startThread(readOnlySettings);

    const start = Date.now();
    const result = await withTimeout(runner.runTurn(threadId, "hi", { timeoutMs: 100 }), 2000, "runTurn");
    const elapsed = Date.now() - start;

    expect(result.status).toBe("interrupted");
    expect(elapsed).toBeLessThan(2000);
  });
});

describe("child death after turn accepted", () => {
  it("settles runTurn instead of hanging when the child exits mid-turn", async () => {
    const runner = await makeRunner("exit-after-turn-start");
    const { threadId } = await runner.startThread(readOnlySettings);

    await expect(withTimeout(runner.runTurn(threadId, "hi"), 2000, "runTurn")).rejects.toMatchObject({
      name: "AppServerExited",
    });
  });
});

describe("per-thread serialization", () => {
  it("does not send the second turn/start on the same thread until the first turn settles", async () => {
    const client = tracked("slow-then-done");
    await client.initialize();
    const runner = new TurnRunner(client);
    const { threadId } = await runner.startThread(readOnlySettings);

    const timing = waitForNotification(client, "test/timing") as Promise<{
      turn1FinishedAt: number;
      turn2ReceivedAt: number;
    }>;

    const [first, second] = await Promise.all([
      runner.runTurn(threadId, "turn1"),
      runner.runTurn(threadId, "turn2"),
    ]);

    const { turn1FinishedAt, turn2ReceivedAt } = await timing;

    expect(first.text).toBe("turn1");
    expect(second.text).toBe("turn2");
    expect(turn2ReceivedAt).toBeGreaterThanOrEqual(turn1FinishedAt);
  });

  it("does not serialize turns on different threads", async () => {
    const client = tracked("two-threads-concurrent");
    await client.initialize();
    const runner = new TurnRunner(client);
    const threadA = await runner.startThread(readOnlySettings);
    const threadB = await runner.startThread(readOnlySettings);

    const [resultA, resultB] = await Promise.all([
      runner.runTurn(threadA.threadId, "a-prompt"),
      runner.runTurn(threadB.threadId, "b-prompt"),
    ]);

    expect(resultA.status).toBe("completed");
    expect(resultB.status).toBe("completed");
  });
});

describe("turnId correlation across a timed-out turn and its successor", () => {
  it("a turn queued behind a timed-out one waits for it to end, and gets none of its late events", async () => {
    const runner = await makeRunner("stale-turn-after-timeout");
    const { threadId } = await runner.startThread(readOnlySettings);

    const resultA = await withTimeout(runner.runTurn(threadId, "a", { timeoutMs: 50 }), 2000, "runTurn A");
    expect(resultA.status).toBe("interrupted");
    expect(resultA.turnId).toBe("uA");

    const resultB = await withTimeout(runner.runTurn(threadId, "b"), 2000, "runTurn B");
    expect(resultB.status).toBe("completed");
    expect(resultB.turnId).toBe("uB");
    expect(resultB.text).toBe("real-B");
    // A's stale error notification must not appear in B's upstreamErrors either -- same
    // turnId-scoping discipline as item/completed and turn/completed above.
    expect(resultB.upstreamErrors).toEqual([]);
  });
});

describe("turnId visibility for same-chunk notifications", () => {
  it("does not drop item/completed and turn/completed written in the same chunk as turn/start's response", async () => {
    const runner = await makeRunner("turn-start-same-chunk-as-event");
    const { threadId } = await runner.startThread(readOnlySettings);

    const result = await withTimeout(runner.runTurn(threadId, "hi"), 2000, "runTurn");

    expect(result.status).toBe("completed");
    expect(result.turnId).toBe("u1");
    expect(result.text).toBe("same-chunk");
  });
});

describe("ensureThread", () => {
  const newLog = (): string => join(mkdtempSync(join(tmpdir(), "turn-runner-ensure-")), "app-server.log");
  const sent = (logFile: string): string[] =>
    existsSync(logFile)
      ? readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => (JSON.parse(l) as { method: string }).method)
          .filter((m) => m !== "test/env")
      : [];

  it("sends nothing itself; the next turn on an unknown thread id resumes it, then starts the turn", async () => {
    const logFile = newLog();
    const runner = await makeRunner("binding-log", { FAKE_LOG: logFile });

    await runner.ensureThread("old-thread", readOnlySettings);
    expect(sent(logFile).filter((m) => m.startsWith("thread/") || m.startsWith("turn/"))).toEqual([]);

    expect((await runner.runTurn("old-thread", "hi")).text).toBe("hi");
    expect(sent(logFile).slice(0, 2)).toEqual(["thread/resume", "turn/start"]);
  });

  it("is a no-op for a threadId this instance already knows about via startThread", async () => {
    const runner = await makeRunner("happy");
    const { threadId } = await runner.startThread(readOnlySettings);

    const start = Date.now();
    await runner.ensureThread(threadId, readOnlySettings);
    const elapsed = Date.now() - start;

    expect(elapsed).toBeLessThan(50);
  });

  it("sends one thread/resume for two concurrent turns on the same never-before-seen id", async () => {
    const logFile = newLog();
    const runner = await makeRunner("binding-log", { FAKE_LOG: logFile });

    await Promise.all([runner.ensureThread("old-thread", readOnlySettings), runner.ensureThread("old-thread", readOnlySettings)]);
    await Promise.all([runner.runTurn("old-thread", "a"), runner.runTurn("old-thread", "b")]);

    expect(sent(logFile).filter((m) => m === "thread/resume")).toHaveLength(1);
  });

  it("a thread/resume error rejects the turn that needed it, and no turn/start is sent", async () => {
    const runner = await makeRunner("resume-error");

    await runner.ensureThread("old-thread", readOnlySettings);

    await expect(withTimeout(runner.runTurn("old-thread", "hi"), 1000, "runTurn")).rejects.toThrow("thread resume failed");
  });
});

describe("thread/resume settings and beforeStart", () => {
  function logged(logFile: string): Array<{ method: string; params: Record<string, unknown> }> {
    if (!existsSync(logFile)) return [];
    return readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  }
  const newLog = (): string => join(mkdtempSync(join(tmpdir(), "turn-runner-test-")), "app-server.log");

  it("ensureThread sends cwd, approvalPolicy and sandbox on thread/resume, but no model", async () => {
    const logFile = newLog();
    const runner = await makeRunner("binding-log", { FAKE_LOG: logFile });

    await runner.ensureThread("old", { cwd: "/tmp/x", approvalPolicy: "on-request", sandbox: "workspace-write", model: "mA" });
    await runner.runTurn("old", "hi");

    expect(logged(logFile).find((l) => l.method === "thread/resume")?.params).toEqual({
      threadId: "old",
      cwd: "/tmp/x",
      approvalPolicy: "on-request",
      sandbox: "workspace-write",
      // the bridge discards the resume's reply, so it asks app-server not to send the history
      excludeTurns: true,
    });
  });

  it("beforeStart runs after the previous turn on the thread settles and before turn/start", async () => {
    const logFile = newLog();
    const runner = await makeRunner("binding-log", { FAKE_LOG: logFile });
    const { threadId } = await runner.startThread(readOnlySettings);
    const seen: number[] = [];

    const first = runner.runTurn(threadId, "slow first");
    const second = runner.runTurn(threadId, "second", {
      beforeStart: async () => {
        // the slow first turn has fully completed, and no second turn/start was sent yet
        seen.push(logged(logFile).filter((l) => l.method === "turn/start").length);
      },
    });

    expect((await first).status).toBe("completed");
    expect((await second).text).toBe("second");
    expect(seen).toEqual([1]);
  });

  it("a throw from beforeStart ends the call without sending turn/start", async () => {
    const logFile = newLog();
    const runner = await makeRunner("binding-log", { FAKE_LOG: logFile });
    const { threadId } = await runner.startThread(readOnlySettings);

    await expect(
      runner.runTurn(threadId, "never sent", {
        beforeStart: async () => {
          throw new Error("revoked");
        },
      }),
    ).rejects.toThrow("revoked");

    expect(logged(logFile).filter((l) => l.method === "turn/start")).toHaveLength(0);
    // and the thread's queue is not stuck behind the failed call
    expect((await runner.runTurn(threadId, "next")).text).toBe("next");
  });
});

// issue #3: a loaded thread keeps its MCP servers running, so the runner unsubscribes each thread
// once its last queued turn settles; app-server then unloads it after its idle delay (probe:
// docs/research/2026-12-07-reground/probe/README.md), and the next turn resumes it.
describe("thread release", () => {
  type Line = { method: string; params: Record<string, unknown> };
  const newLog = (): string => join(mkdtempSync(join(tmpdir(), "turn-runner-release-")), "app-server.log");
  function logged(logFile: string): Line[] {
    if (!existsSync(logFile)) return [];
    return readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Line);
  }
  const methods = (logFile: string): string[] =>
    logged(logFile).map((l) => l.method).filter((m) => m.startsWith("thread/") || m === "turn/start");
  const unsubscribes = (logFile: string, threadId: string): Line[] =>
    logged(logFile).filter((l) => l.method === "thread/unsubscribe" && l.params.threadId === threadId);
  async function untilUnsubscribed(logFile: string, threadId: string, count = 1): Promise<void> {
    const deadline = Date.now() + 2000;
    while (unsubscribes(logFile, threadId).length < count) {
      if (Date.now() > deadline) throw new Error(`no thread/unsubscribe #${count} for ${threadId}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  }
  // long enough for a release that was going to be sent to reach the log
  const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 150));

  async function releaseRunner(env: Record<string, string> = {}): Promise<{ runner: TurnRunner; logFile: string }> {
    const logFile = newLog();
    const client = tracked("binding-log", { FAKE_LOG: logFile, ...env });
    await client.initialize();
    return { runner: new TurnRunner(client, { resumeRetryMs: 10 }), logFile };
  }

  const settings: ThreadSettings = {
    cwd: "/tmp/x",
    approvalPolicy: "on-request",
    sandbox: "workspace-write",
    model: "mA",
    config: { mcp_servers: { claude: { command: "c" } } },
  };
  // what a resume sends: every held setting but the model
  const { model: _model, ...resumeSettings } = settings;

  it("unsubscribes a thread once its turn settles, and the next turn resumes it with the settings it started with", async () => {
    const { runner, logFile } = await releaseRunner();
    const { threadId } = await runner.startThread(settings);

    expect((await runner.runTurn(threadId, "a")).text).toBe("a");
    await untilUnsubscribed(logFile, threadId);
    expect((await runner.runTurn(threadId, "b")).text).toBe("b");
    await untilUnsubscribed(logFile, threadId, 2);

    expect(methods(logFile)).toEqual([
      "thread/start",
      "turn/start",
      "thread/unsubscribe",
      "thread/resume",
      "turn/start",
      "thread/unsubscribe",
    ]);
    expect(unsubscribes(logFile, threadId)[0].params).toEqual({ threadId });
    expect(logged(logFile).find((l) => l.method === "thread/resume")?.params).toEqual({ threadId, ...resumeSettings, excludeTurns: true });
  });

  // app-server restores a thread's own model, effort and instructions on a resume that names no
  // model (confirmed live, docs/research/2026-12-07-reground/probe/resume-metadata.log), so the
  // bridge sends none of them, and no turn re-sends an effort
  it("a resume names no model, effort or instructions, and the turn after it re-sends no effort", async () => {
    const { runner, logFile } = await releaseRunner();
    const { threadId } = await runner.startThread({ ...settings, baseInstructions: "base", developerInstructions: "dev" });

    await runner.runTurn(threadId, "a", { effort: "high", model: "mB" });
    await untilUnsubscribed(logFile, threadId);
    await runner.runTurn(threadId, "b");

    expect(logged(logFile).find((l) => l.method === "thread/resume")?.params).toEqual({ threadId, ...resumeSettings, excludeTurns: true });
    expect(logged(logFile).filter((l) => l.method === "turn/start").map((l) => l.params.effort)).toEqual(["high", undefined]);
  });

  it("does not repeat the effort on a turn that didn't need a resume", async () => {
    const { runner, logFile } = await releaseRunner();
    const { threadId } = await runner.startThread(settings);

    await Promise.all([runner.runTurn(threadId, "slow a", { effort: "high" }), runner.runTurn(threadId, "b")]);

    expect(logged(logFile).filter((l) => l.method === "turn/start").map((l) => l.params.effort)).toEqual(["high", undefined]);
  });

  it("resumes a released thread before beforeStart runs, so its checks come after any wait on the resume", async () => {
    const { runner, logFile } = await releaseRunner();
    const { threadId } = await runner.startThread(settings);
    await runner.runTurn(threadId, "a");
    await untilUnsubscribed(logFile, threadId);
    let seen: string[] = [];

    await runner.runTurn(threadId, "b", {
      beforeStart: async () => {
        seen = methods(logFile);
      },
    });

    expect(seen.slice(-1)).toEqual(["thread/resume"]);
  });

  it("a call refused in beforeStart doesn't release the thread while another turn waits behind it", async () => {
    const { runner, logFile } = await releaseRunner();
    const { threadId } = await runner.startThread(settings);
    await runner.runTurn(threadId, "a");
    await untilUnsubscribed(logFile, threadId);
    const refuse = async (): Promise<void> => {
      throw new Error("revoked");
    };

    const refused = runner.runTurn(threadId, "never sent", { beforeStart: refuse });
    const next = runner.runTurn(threadId, "b");
    await expect(refused).rejects.toThrow("revoked");
    expect((await next).text).toBe("b");
    await untilUnsubscribed(logFile, threadId, 2);
    await settle();

    expect(methods(logFile).slice(2)).toEqual(["thread/unsubscribe", "thread/resume", "turn/start", "thread/unsubscribe"]);
  });

  it("beforeResume runs before each resume attempt, retry included", async () => {
    const { runner, logFile } = await releaseRunner({ FAKE_RESUME_FAILS: "1" });
    const { threadId } = await runner.startThread(settings);
    await runner.runTurn(threadId, "a");
    await untilUnsubscribed(logFile, threadId);
    const resumesSeen: number[] = [];

    await runner.runTurn(threadId, "b", {
      beforeResume: async () => {
        resumesSeen.push(logged(logFile).filter((l) => l.method === "thread/resume").length);
      },
    });

    expect(resumesSeen).toEqual([0, 1]);
  });

  it("beforeResume isn't called for a turn on a thread the runner holds loaded", async () => {
    const { runner } = await releaseRunner();
    const { threadId } = await runner.startThread(settings);
    let calls = 0;

    await runner.runTurn(threadId, "a", { beforeResume: async () => void (calls += 1) });

    expect(calls).toBe(0);
  });

  it("a throw from beforeResume ends the call without resuming the thread or starting a turn", async () => {
    const { runner, logFile } = await releaseRunner();
    const { threadId } = await runner.startThread(settings);
    await runner.runTurn(threadId, "a");
    await untilUnsubscribed(logFile, threadId);
    let checks = 0;
    const refuse = async (): Promise<void> => {
      checks += 1;
      throw new Error("revoked");
    };

    await expect(runner.runTurn(threadId, "b", { beforeResume: refuse })).rejects.toThrow("revoked");
    await settle();

    // a refusal isn't a failed resume, so it isn't retried; and the thread, never loaded again,
    // isn't released twice
    expect(checks).toBe(1);
    expect(methods(logFile)).toEqual(["thread/start", "turn/start", "thread/unsubscribe"]);
  });

  it("supportedEfforts checks the model the runner holds for the thread, which is what a resume applies", async () => {
    // thread/read would report mZ, which model/list doesn't list
    const { runner } = await releaseRunner({ FAKE_READ_MODEL: "mZ" });
    await runner.ensureThread("old", { ...settings, model: "m1" });

    expect(await runner.supportedEfforts({ threadId: "old" })).toEqual({ model: "m1", efforts: ["low", "high"] });
  });

  it("after a release, a resume names no model, even when ensureThread got a stale one", async () => {
    const { runner, logFile } = await releaseRunner();
    const { threadId } = await runner.startThread(settings);
    await runner.runTurn(threadId, "a", { model: "mB" });
    await untilUnsubscribed(logFile, threadId);

    // e.g. a codex-reply that read the thread's binding before the model switch was saved
    await runner.ensureThread(threadId, { ...settings, model: "mStale" });
    await runner.runTurn(threadId, "b");

    const resumes = logged(logFile).filter((l) => l.method === "thread/resume");
    expect(resumes.map((l) => l.params.model)).toEqual([undefined]);
  });

  it("a turn on a released thread that this runner first resumed resumes it again with the settings ensureThread got", async () => {
    const { runner, logFile } = await releaseRunner();
    await runner.ensureThread("old", settings);
    await runner.runTurn("old", "a");
    await untilUnsubscribed(logFile, "old");

    expect((await runner.runTurn("old", "b")).text).toBe("b");

    const resumes = logged(logFile).filter((l) => l.method === "thread/resume");
    expect(resumes.map((l) => l.params)).toEqual([
      { threadId: "old", ...resumeSettings, excludeTurns: true },
      { threadId: "old", ...resumeSettings, excludeTurns: true },
    ]);
  });

  it("holds the release while another turn is queued on the thread, and sends one after the last settles", async () => {
    const { runner, logFile } = await releaseRunner();
    const { threadId } = await runner.startThread(settings);

    await Promise.all([runner.runTurn(threadId, "slow a"), runner.runTurn(threadId, "b")]);
    await untilUnsubscribed(logFile, threadId);
    await settle();

    expect(methods(logFile)).toEqual(["thread/start", "turn/start", "turn/start", "thread/unsubscribe"]);
  });

  it("releases only the thread whose turn settled", async () => {
    const { runner, logFile } = await releaseRunner();
    // a thread released once already; no further turn of its own settles
    await runner.ensureThread("idle", settings);
    await runner.runTurn("idle", "x");
    await untilUnsubscribed(logFile, "idle");
    const { threadId } = await runner.startThread(settings);

    await runner.runTurn(threadId, "a");
    await untilUnsubscribed(logFile, threadId);
    await settle();

    expect(unsubscribes(logFile, "idle")).toHaveLength(1);
  });

  it("releases a thread whose turn failed", async () => {
    const { runner, logFile } = await releaseRunner();
    const { threadId } = await runner.startThread(settings);

    expect((await runner.runTurn(threadId, "fail")).status).toBe("failed");
    await untilUnsubscribed(logFile, threadId);
  });

  it("releases a thread whose turn hit the local timeout", async () => {
    const { runner, logFile } = await releaseRunner();
    const { threadId } = await runner.startThread(settings);

    expect((await runner.runTurn(threadId, "hold", { timeoutMs: 50 })).status).toBe("interrupted");
    // released once the interrupted turn has actually ended
    writeFileSync(`${logFile}.release`, "");
    await untilUnsubscribed(logFile, threadId);
  });

  it("keeps a fresh thread loaded when no turn ever started on it, since app-server can't resume a thread with no rollout", async () => {
    const { runner, logFile } = await releaseRunner();
    const { threadId } = await runner.startThread(settings);
    const refuse = async (): Promise<void> => {
      throw new Error("revoked");
    };

    await expect(runner.runTurn(threadId, "never sent", { beforeStart: refuse })).rejects.toThrow("revoked");
    await settle();
    expect(methods(logFile)).toEqual(["thread/start"]);

    await runner.runTurn(threadId, "b");
    await untilUnsubscribed(logFile, threadId);
    expect(methods(logFile)).toEqual(["thread/start", "turn/start", "thread/unsubscribe"]);
  });

  it("releases a resumed thread even when its turn never started, since a resumed thread has a rollout", async () => {
    const { runner, logFile } = await releaseRunner();
    await runner.ensureThread("old", settings);
    const refuse = async (): Promise<void> => {
      throw new Error("revoked");
    };

    await expect(runner.runTurn("old", "never sent", { beforeStart: refuse })).rejects.toThrow("revoked");
    await untilUnsubscribed(logFile, "old");
  });

  it("swallows a failed unsubscribe, and the next turn still resumes the thread", async () => {
    const { runner, logFile } = await releaseRunner({ FAKE_UNSUBSCRIBE: "error" });
    const { threadId } = await runner.startThread(settings);

    await runner.runTurn(threadId, "a");
    await untilUnsubscribed(logFile, threadId);
    await settle();

    expect((await runner.runTurn(threadId, "b")).text).toBe("b");
    expect(methods(logFile)).toContain("thread/resume");
  });

  it("retries thread/resume once for a thread it released", async () => {
    const { runner, logFile } = await releaseRunner({ FAKE_RESUME_FAILS: "1" });
    const { threadId } = await runner.startThread(settings);
    await runner.runTurn(threadId, "a");
    await untilUnsubscribed(logFile, threadId);

    expect((await runner.runTurn(threadId, "b")).text).toBe("b");
    expect(logged(logFile).filter((l) => l.method === "thread/resume")).toHaveLength(2);
  });

  it("gives up after the one retry, with the resume's own error", async () => {
    const { runner, logFile } = await releaseRunner({ FAKE_RESUME_FAILS: "2" });
    const { threadId } = await runner.startThread(settings);
    await runner.runTurn(threadId, "a");
    await untilUnsubscribed(logFile, threadId);

    await expect(runner.runTurn(threadId, "b")).rejects.toThrow("thread is shutting down");
    expect(logged(logFile).filter((l) => l.method === "thread/resume")).toHaveLength(2);
    expect(logged(logFile).filter((l) => l.method === "turn/start")).toHaveLength(1);
  });

  it("does not retry thread/resume for a thread it never released", async () => {
    const { runner, logFile } = await releaseRunner({ FAKE_RESUME_FAILS: "1" });

    await runner.ensureThread("old", settings);
    await expect(runner.runTurn("old", "a")).rejects.toThrow("thread is shutting down");
    expect(logged(logFile).filter((l) => l.method === "thread/resume")).toHaveLength(1);
  });

  it("unsubscribes after a failed resume, since app-server may have subscribed before failing it", async () => {
    // one failure for "old" (never released, so not retried), then two for the released thread
    const { runner, logFile } = await releaseRunner({ FAKE_RESUME_FAILS: "3" });
    await runner.ensureThread("old", settings);
    await expect(runner.runTurn("old", "a")).rejects.toThrow("thread is shutting down");
    await untilUnsubscribed(logFile, "old");

    const { threadId } = await runner.startThread(settings);
    await runner.runTurn(threadId, "b");
    await untilUnsubscribed(logFile, threadId);
    // a released thread whose resume and its retry both fail
    await expect(runner.runTurn(threadId, "c")).rejects.toThrow("thread is shutting down");
    await untilUnsubscribed(logFile, threadId, 2);
  });

  it("a failed resume's cleanup counts as a release, so the next resume of that thread gets the retry", async () => {
    const { runner, logFile } = await releaseRunner({ FAKE_RESUME_FAILS: "2" });
    await runner.ensureThread("old", settings);
    await expect(runner.runTurn("old", "a")).rejects.toThrow("thread is shutting down");

    expect((await runner.runTurn("old", "b")).text).toBe("b");
    expect(logged(logFile).filter((l) => l.method === "thread/resume")).toHaveLength(3);
  });

  it("doesn't retry a resume when app-server exits, and reports that exit", async () => {
    const { runner, logFile } = await releaseRunner({ FAKE_RESUME_EXIT: "1" });
    const { threadId } = await runner.startThread(settings);
    await runner.runTurn(threadId, "a");
    await untilUnsubscribed(logFile, threadId);

    await expect(runner.runTurn(threadId, "b")).rejects.toMatchObject({ name: "AppServerExited", exitCode: 3 });
  });
});

// item 5 of the 2026-12-07 reground: the turn's deadline starts before turn/start is sent, so an
// app-server that never acknowledges it can't hang the call; and a late acknowledgement must not
// let the next turn on that thread overlap it (owner decision 2026-12-07: hold that thread).
describe("an unacknowledged turn/start", () => {
  type Line = { method: string; params: Record<string, unknown>; seq: number };
  const newLog = (): string => join(mkdtempSync(join(tmpdir(), "turn-runner-ack-")), "app-server.log");
  // in arrival order: the fake logs thread/unsubscribe as it reads it, but other requests only
  // when the scenario gets to them, so the file's own order can differ from the wire's
  const logged = (logFile: string): Line[] =>
    existsSync(logFile)
      ? readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Line).filter((l) => l.seq !== undefined).sort((x, y) => x.seq - y.seq)
      : [];
  // one thread's requests after its thread/start (which names no thread yet), plus the fake's own
  // turn-ended marker, in arrival order
  const onThread = (logFile: string, threadId: string): string[] =>
    logged(logFile)
      .filter((l) => l.method === "test/turnEnded" || l.params?.threadId === threadId)
      .map((l) => (l.method === "turn/start" ? `turn/start ${(l.params.input as Array<{ text: string }>)[0].text}` : l.method));
  const methods = (logFile: string): string[] =>
    logged(logFile).map((l) => l.method).filter((m) => m.startsWith("turn/") || m === "thread/unsubscribe");

  it("returns interrupted at its deadline, with no turn id", async () => {
    const logFile = newLog();
    const runner = await makeRunner("binding-log", { FAKE_LOG: logFile });
    const { threadId } = await runner.startThread(readOnlySettings);

    const result = await withTimeout(runner.runTurn(threadId, "noack", { timeoutMs: 100 }), 2000, "runTurn");

    expect(result).toMatchObject({ status: "interrupted", turnId: "", text: "" });
  });

  it("holds the thread until the late acknowledgement, interrupts that turn, then runs the next", async () => {
    const logFile = newLog();
    const runner = await makeRunner("binding-log", { FAKE_LOG: logFile });
    const { threadId } = await runner.startThread(readOnlySettings);

    const timedOut = await runner.runTurn(threadId, "noack", { timeoutMs: 100 });
    expect(timedOut.status).toBe("interrupted");
    const next = runner.runTurn(threadId, "b");
    await new Promise((r) => setTimeout(r, 300));
    expect(methods(logFile)).toEqual(["turn/start"]);

    writeFileSync(`${logFile}.ack`, "");
    expect((await withTimeout(next, 2000, "next turn")).text).toBe("b");

    expect(methods(logFile).slice(0, 3)).toEqual(["turn/start", "turn/interrupt", "turn/start"]);
    expect(logged(logFile).find((l) => l.method === "turn/interrupt")?.params).toEqual({ threadId, turnId: "u1" });
  });

  it("after a late acknowledgement, the next turn waits until the interrupted turn has really ended", async () => {
    const logFile = newLog();
    const runner = await makeRunner("binding-log", { FAKE_LOG: logFile });
    const { threadId } = await runner.startThread(readOnlySettings);
    await runner.runTurn(threadId, "noack-run", { timeoutMs: 100 });
    const next = runner.runTurn(threadId, "b");

    writeFileSync(`${logFile}.ack`, "");

    expect((await withTimeout(next, 3000, "next turn")).text).toBe("b");
    expect(logged(logFile).map((l) => l.method).filter((m) => m.startsWith("turn/") || m === "test/turnEnded")).toEqual([
      "turn/start",
      "turn/interrupt",
      "test/turnEnded",
      "turn/start",
    ]);
  });

  it("a turn that answers and ends before its acknowledgement, within the deadline, returns its answer", async () => {
    const logFile = newLog();
    const runner = await makeRunner("binding-log", { FAKE_LOG: logFile });
    const { threadId } = await runner.startThread(readOnlySettings);
    writeFileSync(`${logFile}.ack`, "");

    const result = await withTimeout(runner.runTurn(threadId, "noack-done answer", { timeoutMs: 1500 }), 1000, "runTurn");

    expect(result).toMatchObject({ status: "completed", turnId: "u1", text: "noack-done answer" });
    expect(methods(logFile)).not.toContain("turn/interrupt");
  });

  it("a late acknowledgement for a turn that already ended frees the thread at once, with no interrupt", async () => {
    const logFile = newLog();
    const runner = await makeRunner("binding-log", { FAKE_LOG: logFile });
    const { threadId } = await runner.startThread(readOnlySettings);
    await runner.runTurn(threadId, "noack-done", { timeoutMs: 100 });
    const next = runner.runTurn(threadId, "b");

    writeFileSync(`${logFile}.ack`, "");

    expect((await withTimeout(next, 2000, "next turn")).text).toBe("b");
    expect(methods(logFile).filter((m) => m.startsWith("turn/"))).toEqual(["turn/start", "turn/start"]);
  });

  it("a held thread is freed when the app-server dies before the late turn ends", async () => {
    const logFile = newLog();
    const client = tracked("binding-log", { FAKE_LOG: logFile });
    await client.initialize();
    const runner = new TurnRunner(client);
    const { threadId } = await runner.startThread(readOnlySettings);
    await runner.runTurn(threadId, "noack-run", { timeoutMs: 100 });
    const next = runner.runTurn(threadId, "b");
    next.catch(() => undefined);
    writeFileSync(`${logFile}.ack`, "");
    await vi.waitFor(() => expect(methods(logFile)).toContain("turn/interrupt"), { timeout: 2000 });

    client.close();

    await expect(withTimeout(next, 2000, "next turn")).rejects.toMatchObject({ name: "AppServerExited" });
  });

  it("while one thread is held, another thread runs and is released, and its turn's end doesn't free the hold", async () => {
    const logFile = newLog();
    const runner = await makeRunner("binding-log", { FAKE_LOG: logFile });
    const a = (await runner.startThread(readOnlySettings)).threadId;
    const b = (await runner.startThread(readOnlySettings)).threadId;
    await runner.runTurn(a, "noack-run", { timeoutMs: 100 });
    const queued = runner.runTurn(a, "a2");

    // before the late acknowledgement: thread b runs and is released while a is held
    expect((await withTimeout(runner.runTurn(b, "b1"), 2000, "b1")).text).toBe("b1");
    await vi.waitFor(() => expect(onThread(logFile, b)).toContain("thread/unsubscribe"), { timeout: 2000 });
    expect(onThread(logFile, a)).toEqual(["turn/start noack-run"]);
    // after it, while a's interrupted turn takes 200 ms to end: b's turn ends, a stays held
    writeFileSync(`${logFile}.ack`, "");
    await vi.waitFor(() => expect(onThread(logFile, a)).toContain("turn/interrupt"), { timeout: 2000 });
    expect((await withTimeout(runner.runTurn(b, "b2"), 2000, "b2")).text).toBe("b2");

    expect((await withTimeout(queued, 3000, "a2")).text).toBe("a2");
    expect(onThread(logFile, a).filter((m) => m !== "thread/unsubscribe" && m !== "thread/resume")).toEqual([
      "turn/start noack-run",
      "turn/interrupt",
      "test/turnEnded",
      "turn/start a2",
    ]);
  });

  it.each([
    ["its deadline", { timeoutMs: 100 }],
    ["a cancel", { cancelAfterMs: 100 }],
  ])("an acknowledged turn stopped by %s holds its thread until it has ended", async (_how, how) => {
    const logFile = newLog();
    const runner = await makeRunner("binding-log", { FAKE_LOG: logFile });
    const { threadId } = await runner.startThread(readOnlySettings);
    writeFileSync(`${logFile}.ack`, "");
    const cancel = new AbortController();
    if ("cancelAfterMs" in how) setTimeout(() => cancel.abort(), how.cancelAfterMs);

    const stopped = await withTimeout(runner.runTurn(threadId, "noack-run", { timeoutMs: "timeoutMs" in how ? how.timeoutMs : 5000, signal: cancel.signal }), 2000, "stopped");
    const queued = runner.runTurn(threadId, "a2");

    expect(stopped).toMatchObject({ status: "interrupted", turnId: "u1" });
    expect((await withTimeout(queued, 3000, "a2")).text).toBe("a2");
    expect(onThread(logFile, threadId).filter((m) => m !== "thread/unsubscribe")).toEqual(["turn/start noack-run", "turn/interrupt", "test/turnEnded", "turn/start a2"]);
  });

  it("a turn that ended before its deadline but is acknowledged after it frees the thread with no interrupt", async () => {
    const logFile = newLog();
    const runner = await makeRunner("binding-log", { FAKE_LOG: logFile });
    const { threadId } = await runner.startThread(readOnlySettings);

    expect(await runner.runTurn(threadId, "noack-early-end", { timeoutMs: 300 })).toMatchObject({ status: "interrupted", turnId: "" });
    const next = runner.runTurn(threadId, "b");
    writeFileSync(`${logFile}.ack`, "");

    expect((await withTimeout(next, 2000, "b")).text).toBe("b");
    expect(onThread(logFile, threadId)).not.toContain("turn/interrupt");
  });

  it("an error sent before the acknowledgement, within the deadline, reaches upstreamErrors", async () => {
    const logFile = newLog();
    writeFileSync(`${logFile}.ack`, "");
    const runner = await makeRunner("binding-log", { FAKE_LOG: logFile });
    const { threadId } = await runner.startThread(readOnlySettings);

    const result = await withTimeout(runner.runTurn(threadId, "noack-early-end", { timeoutMs: 1500 }), 1200, "runTurn");

    expect(result).toMatchObject({ status: "completed", text: "noack-early-end", upstreamErrors: [{ message: "early-err", code: "usageLimitExceeded" }] });
  });

  it("a cancel before the acknowledgement returns at once, and the late turn is interrupted", async () => {
    const logFile = newLog();
    const runner = await makeRunner("binding-log", { FAKE_LOG: logFile });
    const { threadId } = await runner.startThread(readOnlySettings);
    const cancel = new AbortController();
    setTimeout(() => cancel.abort(), 100);

    const result = await withTimeout(runner.runTurn(threadId, "noack-run", { timeoutMs: 10_000, signal: cancel.signal }), 1000, "runTurn");
    writeFileSync(`${logFile}.ack`, "");

    expect(result).toMatchObject({ status: "interrupted", turnId: "", text: "", errorText: "turn was cancelled by the caller" });
    expect((await withTimeout(runner.runTurn(threadId, "b"), 2000, "b")).text).toBe("b");
    expect(onThread(logFile, threadId).filter((m) => m.startsWith("turn/"))).toEqual(["turn/start noack-run", "turn/interrupt", "turn/start b"]);
  });

  it("a hold ends when app-server answers the interrupt, even with no turn/completed", async () => {
    const logFile = newLog();
    writeFileSync(`${logFile}.ack`, "");
    const runner = await makeRunner("binding-log", { FAKE_LOG: logFile });
    const { threadId } = await runner.startThread(readOnlySettings);

    expect(await runner.runTurn(threadId, "noack-run-silent", { timeoutMs: 100 })).toMatchObject({ status: "interrupted", turnId: "u1" });

    expect((await withTimeout(runner.runTurn(threadId, "a2"), 2000, "a2")).text).toBe("a2");
  });

  it("another turn on the held thread ending doesn't free the hold", async () => {
    const logFile = newLog();
    const runner = await makeRunner("binding-log", { FAKE_LOG: logFile });
    const { threadId } = await runner.startThread(readOnlySettings);
    await runner.runTurn(threadId, "noack-run-stray", { timeoutMs: 100 });
    const queued = runner.runTurn(threadId, "a2");

    writeFileSync(`${logFile}.ack`, "");

    expect((await withTimeout(queued, 3000, "a2")).text).toBe("a2");
    expect(onThread(logFile, threadId).filter((m) => m !== "thread/unsubscribe")).toEqual(["turn/start noack-run-stray", "turn/interrupt", "test/turnEnded", "turn/start a2"]);
  });

  it("a held thread that was resumed is released only after its late turn has ended", async () => {
    const logFile = newLog();
    const runner = await makeRunner("binding-log", { FAKE_LOG: logFile });
    const { threadId } = await runner.startThread(readOnlySettings);
    await runner.runTurn(threadId, "a");
    await vi.waitFor(() => expect(onThread(logFile, threadId)).toContain("thread/unsubscribe"), { timeout: 2000 });
    await runner.runTurn(threadId, "noack-run", { timeoutMs: 100 });
    await new Promise((r) => setTimeout(r, 200));

    writeFileSync(`${logFile}.ack`, "");

    await vi.waitFor(() => expect(onThread(logFile, threadId).filter((m) => m === "thread/unsubscribe")).toHaveLength(2), { timeout: 3000 });
    expect(onThread(logFile, threadId).slice(2)).toEqual(["thread/resume", "turn/start noack-run", "turn/interrupt", "test/turnEnded", "thread/unsubscribe"]);
  });

  it("a late acknowledgement still records the model its turn switched to, for later effort checks", async () => {
    const logFile = newLog();
    const runner = await makeRunner("binding-log", { FAKE_LOG: logFile });
    const { threadId } = await runner.startThread(readOnlySettings);
    await runner.runTurn(threadId, "noack-run", { timeoutMs: 100, model: "mB" });

    writeFileSync(`${logFile}.ack`, "");
    await vi.waitFor(() => expect(onThread(logFile, threadId)).toContain("test/turnEnded"), { timeout: 3000 });

    // the fake lists only m1: an effort check against mB finds nothing to check against
    expect(await runner.supportedEfforts({ threadId })).toBeUndefined();
  });

  it("after a resume, effort checks use the model app-server resumed the thread on", async () => {
    const logFile = newLog();
    // another process switched the thread to m2 while this one had released it
    const runner = await makeRunner("binding-log", { FAKE_LOG: logFile, FAKE_RESUME_MODEL: "m2" });
    const { threadId } = await runner.startThread({ ...readOnlySettings, model: "m1" });
    await runner.runTurn(threadId, "a");
    await vi.waitFor(() => expect(onThread(logFile, threadId)).toContain("thread/unsubscribe"), { timeout: 2000 });
    let checked: unknown;

    await runner.runTurn(threadId, "b", { beforeStart: async () => void (checked = await runner.supportedEfforts({ threadId })) });

    expect(checked).toEqual({ model: "m2", efforts: ["medium"] });
  });

  it("the deadline's result keeps the answer received so far", async () => {
    const logFile = newLog();
    const runner = await makeRunner("binding-log", { FAKE_LOG: logFile });
    const { threadId } = await runner.startThread(readOnlySettings);

    const result = await withTimeout(runner.runTurn(threadId, "hold-said", { timeoutMs: 150 }), 2000, "runTurn");

    expect(result).toMatchObject({ status: "interrupted", turnId: "u1", text: "so far" });
    writeFileSync(`${logFile}.release`, "");
  });

  it("a late acknowledgement with nothing queued is interrupted, and the thread then released", async () => {
    const logFile = newLog();
    const runner = await makeRunner("binding-log", { FAKE_LOG: logFile });
    const { threadId } = await runner.startThread(readOnlySettings);
    await runner.runTurn(threadId, "noack", { timeoutMs: 100 });
    await new Promise((r) => setTimeout(r, 200));
    expect(methods(logFile)).toEqual(["turn/start"]);

    writeFileSync(`${logFile}.ack`, "");

    await vi.waitFor(() => expect(methods(logFile)).toEqual(["turn/start", "turn/interrupt", "thread/unsubscribe"]), { timeout: 2000 });
  });

  it("an acknowledgement in time keeps the old behaviour: the deadline then interrupts the started turn", async () => {
    const logFile = newLog();
    const runner = await makeRunner("binding-log", { FAKE_LOG: logFile });
    const { threadId } = await runner.startThread(readOnlySettings);

    const result = await withTimeout(runner.runTurn(threadId, "hold", { timeoutMs: 150 }), 2000, "runTurn");

    expect(result).toMatchObject({ status: "interrupted", turnId: "u1" });
    // the fake handles one message at a time, so it logs the interrupt only once the held turn ends
    writeFileSync(`${logFile}.release`, "");
    await vi.waitFor(() => expect(logged(logFile).find((l) => l.method === "turn/interrupt")?.params).toEqual({ threadId, turnId: "u1" }), { timeout: 2000 });
  });
});
