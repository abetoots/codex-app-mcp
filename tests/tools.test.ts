import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AppServerClient } from "../src/app-server-client.js";
import { BindingStore } from "../src/thread-binding.js";
import { TurnRunner } from "../src/turn-runner.js";
import { createCodexTool, createCodexReplyTool, PARTIAL_ANSWER_NOTE, type BindingDeps, type TurnRunnerLike } from "../src/tools.js";

const fakeServerPath = fileURLToPath(new URL("./fake-app-server.mjs", import.meta.url));

const clients: AppServerClient[] = [];

// binding deps for tests that are not about bindings: a real store in a temp dir, and a grant
// checker that allows everything with a fixed standing hash. the reply tool refuses a thread
// with no binding, so the thread ids a test replies to are seeded.
async function deps(...seededThreads: string[]): Promise<BindingDeps> {
  const bindings = new BindingStore(join(mkdtempSync(join(tmpdir(), "tools-test-")), "bindings"));
  for (const threadId of seededThreads) {
    await bindings.save({
      schema: 1,
      threadId,
      cwd: "/tmp/x",
      project: null,
      grantId: null,
      grantRevision: null,
      expiresAt: null,
      effectiveHash: "h0",
      approvalPolicy: "never",
      sandbox: "read-only",
      createdAt: "2026-10-28T00:00:00Z",
    });
  }
  const decision = {
    allowed: true,
    reason: "no-project",
    project: null,
    grantRevision: null,
    expiresAt: null,
    roots: [],
    effectiveHash: "h0",
  };
  return { bindings, grants: { check: async () => decision } };
}
const REPLY_THREADS = ["old-thread", "legacy-thread", "never-seen-before", "old"];

function tracked(scenario: string, env: Record<string, string> = {}): AppServerClient {
  const client = new AppServerClient({
    command: process.execPath,
    args: [fakeServerPath],
    env: { ...process.env, FAKE_SCENARIO: scenario, ...env },
  });
  clients.push(client);
  return client;
}

async function makeRunner(scenario: string, env: Record<string, string> = {}): Promise<TurnRunner> {
  const client = tracked(scenario, env);
  await client.initialize();
  return new TurnRunner(client);
}

function waitForNotification(client: AppServerClient, method: string): Promise<unknown> {
  return new Promise((resolve) => {
    const unsubscribe = client.on(method, (params) => {
      unsubscribe();
      resolve(params);
    });
  });
}

// a minimal RequestHandlerExtra stand-in -- the handlers under test only touch _meta and
// sendNotification (for progress pings), so that's all this needs to provide.
function fakeExtra(progressToken?: string): {
  _meta?: { progressToken: string };
  sendNotification: ReturnType<typeof vi.fn>;
} {
  return {
    _meta: progressToken !== undefined ? { progressToken } : undefined,
    sendNotification: vi.fn(async () => {}),
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function asExtra(fake: ReturnType<typeof fakeExtra>): any {
  return fake;
}

afterEach(() => {
  for (const client of clients.splice(0)) client.close();
});

const defaultCodexInput = {
  prompt: "hi",
  model: undefined,
  profile: undefined,
  cwd: undefined,
  grant: undefined,
  "approval-policy": "never" as const,
  sandbox: "read-only" as const,
  config: undefined,
  "base-instructions": undefined,
  "developer-instructions": undefined,
  "compact-prompt": undefined,
  effort: undefined,
  "timeout-seconds": 900,
};

describe("codex tool", () => {
  it("returns the answer and delegation-unavailable note with default settings", async () => {
    const runner = await makeRunner("happy");
    const tool = createCodexTool(runner, await deps());

    const result = await tool.handler(defaultCodexInput, asExtra(fakeExtra()));

    expect(result.isError).toBeFalsy();
    expect(result.content).toEqual([{ type: "text", text: "Delegation is unavailable for this thread.\n\npong" }]);
    expect(result.structuredContent).toMatchObject({
      threadId: "t1",
      turnId: "u1",
      status: "completed",
      declinedRequests: [],
    });
  });

  it("a turn that completes with zero text is treated as an error, not a silent empty success", async () => {
    const runner = await makeRunner("completed-with-no-text");
    const tool = createCodexTool(runner, await deps());

    const result = await tool.handler(defaultCodexInput, asExtra(fakeExtra()));

    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text.length).toBeGreaterThan(0);
    expect((result.content[0] as { text: string }).text).toMatch(/no text|stale|empty/i);
    expect(result.structuredContent).toMatchObject({
      threadId: "t1",
      turnId: "u1",
      status: "completed",
      declinedRequests: [],
    });
    // structuredContent must explain the failure, not just report status:"completed" bare
    expect(typeof (result.structuredContent as { errorText?: unknown }).errorText).toBe("string");
  });

  it("a turn with only commentary is an empty completion, not progress text passed off as the answer", async () => {
    const runner = await makeRunner("scripted-items", { FAKE_ITEMS: JSON.stringify([{ phase: "commentary", text: "Checking now" }]) });
    const tool = createCodexTool(runner, await deps());

    const result = await tool.handler(defaultCodexInput, asExtra(fakeExtra()));

    expect(result.isError).toBe(true);
    const text = (result.content[0] as { text: string }).text;
    expect(text).not.toContain("Checking now");
    expect(text).toMatch(/no text response/);
  });

  it("a partial answer with no final is returned with a note saying so, not as an error", async () => {
    const runner = await makeRunner("scripted-items", { FAKE_ITEMS: JSON.stringify([{ phase: "partial_answer", text: "maybe 42" }]) });
    const tool = createCodexTool(runner, await deps());

    const result = await tool.handler(defaultCodexInput, asExtra(fakeExtra()));

    expect(result.isError).toBeFalsy();
    const text = (result.content[0] as { text: string }).text;
    expect(text.endsWith(`${PARTIAL_ANSWER_NOTE}\n\nmaybe 42`)).toBe(true);
    expect(result.structuredContent).toMatchObject({ content: text, status: "completed" });
  });

  it("a call already cancelled starts no thread", async () => {
    const runner = await makeRunner("happy");
    const startThread = vi.spyOn(runner, "startThread");
    const tool = createCodexTool(runner, await deps());
    const cancel = new AbortController();
    cancel.abort();

    const result = await tool.handler(defaultCodexInput, asExtra({ ...fakeExtra(), signal: cancel.signal }));

    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain("cancelled by the caller");
    expect(startThread).not.toHaveBeenCalled();
  });

  it("a call cancelled during thread/start saves no binding and lets go of the thread", async () => {
    const runner = await makeRunner("happy");
    const cancel = new AbortController();
    // the cancel lands while thread/start is in flight
    const startThread = runner.startThread.bind(runner);
    vi.spyOn(runner, "startThread").mockImplementation(async (options) => {
      const started = await startThread(options);
      cancel.abort();
      return started;
    });
    const discardThread = vi.spyOn(runner, "discardThread");
    const runTurn = vi.spyOn(runner, "runTurn");
    const d = await deps();
    const save = vi.spyOn(d.bindings, "save");
    const tool = createCodexTool(runner, d);

    const result = await tool.handler(defaultCodexInput, asExtra({ ...fakeExtra(), signal: cancel.signal }));

    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain("cancelled by the caller");
    expect(runTurn).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(discardThread).toHaveBeenCalledWith("t1");
  });

  it("a call cancelled after its turn was sent lets go of its thread too", async () => {
    const runner = await makeRunner("happy");
    const cancel = new AbortController();
    // cancelled while turn/start awaits its reply: the call returns interrupted, with no turn id
    const runTurn = vi.spyOn(runner, "runTurn").mockImplementation(async (threadId) => {
      cancel.abort();
      return { threadId, turnId: "", status: "interrupted", text: "", errorText: "turn was cancelled by the caller", declinedRequests: [], upstreamErrors: [] };
    });
    const discardThread = vi.spyOn(runner, "discardThread");
    const tool = createCodexTool(runner, await deps());

    await tool.handler(defaultCodexInput, asExtra({ ...fakeExtra(), signal: cancel.signal }));

    expect(runTurn.mock.calls[0][2]?.signal).toBe(cancel.signal);
    expect(discardThread).toHaveBeenCalledWith("t1");
  });

  it("a call cancelled during its binding save looks up no effort and lets go of its thread", async () => {
    const runner = await makeRunner("happy");
    const cancel = new AbortController();
    const d = await deps();
    const save = d.bindings.save.bind(d.bindings);
    vi.spyOn(d.bindings, "save").mockImplementation(async (binding) => {
      await save(binding);
      cancel.abort();
    });
    const supportedEfforts = vi.spyOn(runner, "supportedEfforts");
    const discardThread = vi.spyOn(runner, "discardThread");
    const tool = createCodexTool(runner, d);

    const result = await tool.handler({ ...defaultCodexInput, effort: "low" }, asExtra({ ...fakeExtra(), signal: cancel.signal }));

    expect(result.isError).toBe(true);
    expect(supportedEfforts).not.toHaveBeenCalled();
    expect(discardThread).toHaveBeenCalledWith("t1");
  });

  it("a call cancelled during a check that finds its effort invalid lets go of its thread", async () => {
    const runner = await makeRunner("happy");
    const cancel = new AbortController();
    vi.spyOn(runner, "supportedEfforts").mockImplementation(async () => {
      cancel.abort();
      return { model: "m1", efforts: ["low"] };
    });
    const discardThread = vi.spyOn(runner, "discardThread");
    const tool = createCodexTool(runner, await deps());

    const result = await tool.handler({ ...defaultCodexInput, effort: "turbo" }, asExtra({ ...fakeExtra(), signal: cancel.signal }));

    expect(result.isError).toBe(true);
    expect(discardThread).toHaveBeenCalledWith("t1");
  });

  it("a turn that fails to start, uncancelled, keeps its thread: the caller gets the id to retry", async () => {
    const runner = await makeRunner("happy");
    vi.spyOn(runner, "runTurn").mockRejectedValue(new Error("turn start failed"));
    const discardThread = vi.spyOn(runner, "discardThread");
    const tool = createCodexTool(runner, await deps());

    const result = await tool.handler(defaultCodexInput, asExtra(fakeExtra()));

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ threadId: "t1" });
    expect(discardThread).not.toHaveBeenCalled();
  });

  it("a failed turn returns the answer it had so far, then the upstream reason, as an error", async () => {
    const runner = await makeRunner("scripted-items", {
      FAKE_ITEMS: JSON.stringify([{ phase: "final_answer", text: "done so far" }]),
      FAKE_TURN_STATUS: "failed",
      FAKE_TURN_ERROR: "boom",
    });
    const tool = createCodexTool(runner, await deps());

    const result = await tool.handler(defaultCodexInput, asExtra(fakeExtra()));

    expect(result.isError).toBe(true);
    const text = (result.content[0] as { text: string }).text;
    expect(text.endsWith("done so far\n\nboom")).toBe(true);
    expect(result.structuredContent).toMatchObject({ content: text, status: "failed", errorText: "boom" });
  });

  it("an upstream interruption is not reported as a timeout", async () => {
    const runner = await makeRunner("scripted-items", {
      FAKE_ITEMS: JSON.stringify([{ phase: "final_answer", text: "half" }]),
      FAKE_TURN_STATUS: "interrupted",
      FAKE_TURN_ERROR: "rate limited",
    });
    const tool = createCodexTool(runner, await deps());

    const result = await tool.handler(defaultCodexInput, asExtra(fakeExtra()));

    expect(result.isError).toBe(true);
    const text = (result.content[0] as { text: string }).text;
    expect(text.endsWith("half\n\nrate limited")).toBe(true);
    expect(text).not.toContain("after timeout");
    expect(result.structuredContent).toMatchObject({ content: text, status: "interrupted", errorText: "rate limited" });
  });

  it("surfaces the real upstream reason (not the generic guess) when app-server sent one", async () => {
    const runner = await makeRunner("usage-limit-then-empty");
    const tool = createCodexTool(runner, await deps());

    const result = await tool.handler(defaultCodexInput, asExtra(fakeExtra()));

    expect(result.isError).toBe(true);
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain("usageLimitExceeded");
    expect(text).toContain("You've hit your usage limit.");
    expect(result.structuredContent).toMatchObject({
      upstreamErrors: [{ message: "You've hit your usage limit.", code: "usageLimitExceeded" }],
    });
    expect((result.structuredContent as { errorText: string }).errorText).toContain("usageLimitExceeded");
  });

  it("rejects `profile` without ever calling the TurnRunner", async () => {
    const startThread = vi.fn();
    const runTurn = vi.fn();
    const ensureThread = vi.fn();
    const stub: TurnRunnerLike = { startThread, runTurn, ensureThread };
    const tool = createCodexTool(stub, await deps());

    const result = await tool.handler({ ...defaultCodexInput, profile: "my-profile" }, asExtra(fakeExtra()));

    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({ type: "text" });
    expect((result.content[0] as { text: string }).text).toMatch(/profile/i);
    expect((result.content[0] as { text: string }).text).toMatch(/ThreadStartParams/);
    expect(startThread).not.toHaveBeenCalled();
    expect(runTurn).not.toHaveBeenCalled();
    expect(result.structuredContent).toBeUndefined();
  });

  it("maps approval-policy 'on-failure' to 'on-request' sent to app-server, and notes the substitution", async () => {
    const runner = await makeRunner("echo-thread-start");
    const tool = createCodexTool(runner, await deps());

    const client = clients[clients.length - 1];
    const echo = waitForNotification(client, "test/echo") as Promise<{
      receivedThreadStart: { approvalPolicy: string };
    }>;

    const result = await tool.handler({ ...defaultCodexInput, "approval-policy": "on-failure" }, asExtra(fakeExtra()));
    const { receivedThreadStart } = await echo;

    expect(receivedThreadStart.approvalPolicy).toBe("on-request");
    expect(result.isError).toBeFalsy();
    expect((result.content[0] as { text: string }).text).toMatch(/on-failure.*on-request/);
  });

  it("sends effort on the first turn/start, and leaves it out entirely when not given", async () => {
    for (const [effort, expected] of [["high", "high"], [undefined, undefined]] as const) {
      const runner = await makeRunner("effort-validation");
      const tool = createCodexTool(runner, await deps());
      const client = clients[clients.length - 1];
      const echo = waitForNotification(client, "test/echo") as Promise<{ receivedTurnStart: Record<string, unknown> }>;

      const result = await tool.handler({ ...defaultCodexInput, effort }, asExtra(fakeExtra()));
      const { receivedTurnStart } = await echo;

      expect(result.isError).toBeFalsy();
      expect(receivedTurnStart.effort).toBe(expected);
      expect("effort" in receivedTurnStart).toBe(expected !== undefined);
      // `codex` sets model at thread level (thread/start), not per turn
      expect("model" in receivedTurnStart).toBe(false);
    }
  });

  it("folds compact-prompt into developer-instructions and notes it", async () => {
    const runner = await makeRunner("happy");
    const tool = createCodexTool(runner, await deps());

    const result = await tool.handler(
      { ...defaultCodexInput, "developer-instructions": "be terse", "compact-prompt": "summarize now" },
      asExtra(fakeExtra()),
    );

    expect(result.isError).toBeFalsy();
    expect((result.content[0] as { text: string }).text).toMatch(/compact-prompt/);
  });

  it("thread/start succeeds but turn/start itself errors -> isError, threadId still present", async () => {
    const runner = await makeRunner("turn-start-error");
    const tool = createCodexTool(runner, await deps());

    const result = await tool.handler(defaultCodexInput, asExtra(fakeExtra()));

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ threadId: "t1" });
    expect((result.content[0] as { text: string }).text).toMatch(/turn start failed/);
  });

  it("thread/start itself fails -> isError, no threadId was ever obtained so structuredContent has none", async () => {
    const runner = await makeRunner("rpc-error");
    const tool = createCodexTool(runner, await deps());

    const result = await tool.handler(defaultCodexInput, asExtra(fakeExtra()));

    expect(result.isError).toBe(true);
    expect(result.structuredContent?.threadId).toBeUndefined();
    expect((result.content[0] as { text: string }).text).toMatch(/thread start failed/);
  });

  it("a turn resolving with status failed -> isError, errorText present, threadId present", async () => {
    const runner = await makeRunner("failed-turn");
    const discardThread = vi.spyOn(runner, "discardThread");
    const tool = createCodexTool(runner, await deps());

    const result = await tool.handler(defaultCodexInput, asExtra(fakeExtra()));

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ threadId: "t1", status: "failed", errorText: "boom" });
    expect(discardThread).not.toHaveBeenCalled();
    expect((result.content[0] as { text: string }).text).toMatch(/boom/);
  });

  it("a turn interrupted by caller timeout -> isError, threadId present", async () => {
    const runner = await makeRunner("hangs");
    const discardThread = vi.spyOn(runner, "discardThread");
    const tool = createCodexTool(runner, await deps());

    const result = await tool.handler({ ...defaultCodexInput, "timeout-seconds": 1 }, asExtra(fakeExtra()));

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ threadId: "t1", status: "interrupted" });
    expect(discardThread).not.toHaveBeenCalled();
    expect((result.content[0] as { text: string }).text).toMatch(/interrupted after timeout/);
  }, 3000);

  it("sends notifications/progress roughly every 10s while a turn is in flight, when a progressToken is present", async () => {
    vi.useFakeTimers();
    try {
      const startThread = vi.fn().mockResolvedValue({ threadId: "t1" });
      let resolveRunTurn: (value: unknown) => void = () => {};
      const runTurn = vi.fn(
        () =>
          new Promise((resolve) => {
            resolveRunTurn = resolve;
          }),
      );
      const stub: TurnRunnerLike = { startThread, runTurn, ensureThread: vi.fn() } as unknown as TurnRunnerLike;
      // an instant save, so no real file i/o has to finish inside the fake-timer window
      const stubDeps = await deps();
      vi.spyOn(stubDeps.bindings, "save").mockResolvedValue();
      const tool = createCodexTool(stub, stubDeps);
      const extra = fakeExtra("token-1");

      const handlerPromise = tool.handler(defaultCodexInput, asExtra(extra));
      await vi.advanceTimersByTimeAsync(25_000);

      expect(extra.sendNotification).toHaveBeenCalledTimes(2);
      expect(extra.sendNotification).toHaveBeenCalledWith({
        method: "notifications/progress",
        params: { progressToken: "token-1", progress: 1 },
      });

      resolveRunTurn({
        threadId: "t1",
        turnId: "u1",
        status: "completed",
        text: "pong",
        declinedRequests: [],
      });
      await handlerPromise;

      await vi.advanceTimersByTimeAsync(30_000);
      expect(extra.sendNotification).toHaveBeenCalledTimes(2); // no more pings after settling
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not send progress notifications when no progressToken is present", async () => {
    const runner = await makeRunner("happy");
    const tool = createCodexTool(runner, await deps());
    const extra = fakeExtra();

    await tool.handler(defaultCodexInput, asExtra(extra));

    expect(extra.sendNotification).not.toHaveBeenCalled();
  });
});

const defaultReplyInput = {
  threadId: undefined,
  conversationId: undefined,
  prompt: "what did you say?",
  model: undefined,
  effort: undefined,
  "timeout-seconds": 900,
};

describe("codex-reply tool", () => {
  it("happy path with threadId continues correctly, structuredContent.threadId present", async () => {
    const runner = await makeRunner("resume-then-turn");
    const tool = createCodexReplyTool(runner, await deps(...REPLY_THREADS));

    const result = await tool.handler({ ...defaultReplyInput, threadId: "old-thread" }, asExtra(fakeExtra()));

    expect(result.isError).toBeFalsy();
    expect(result.content).toEqual([{ type: "text", text: "what did you say?" }]);
    expect(result.structuredContent).toMatchObject({ threadId: "old-thread", status: "completed" });
  });

  it("a resumed turn that completes with zero text is treated as an error, matching the codex tool's behavior", async () => {
    const runner = await makeRunner("resume-then-empty-turn");
    const tool = createCodexReplyTool(runner, await deps(...REPLY_THREADS));

    const result = await tool.handler({ ...defaultReplyInput, threadId: "old-thread" }, asExtra(fakeExtra()));

    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toMatch(/no text|stale|empty/i);
    expect(result.structuredContent).toMatchObject({ threadId: "old-thread", status: "completed" });
    expect(typeof (result.structuredContent as { errorText?: unknown }).errorText).toBe("string");
  });

  it.each(["binding load", "grant check"])("a call cancelled during its %s goes no further", async (step) => {
    const runner = await makeRunner("resume-then-turn");
    const d = await deps(...REPLY_THREADS);
    const cancel = new AbortController();
    const load = d.bindings.load.bind(d.bindings);
    const check = d.grants.check.bind(d.grants);
    vi.spyOn(d.bindings, "load").mockImplementation(async (id) => {
      if (step === "binding load") cancel.abort();
      return load(id);
    });
    const checkSpy = vi.spyOn(d.grants, "check").mockImplementation(async (request) => {
      if (step === "grant check") cancel.abort();
      return check(request);
    });
    const ensureThread = vi.spyOn(runner, "ensureThread");
    const tool = createCodexReplyTool(runner, d);

    const result = await tool.handler({ ...defaultReplyInput, threadId: "old-thread" }, asExtra({ ...fakeExtra(), signal: cancel.signal }));

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ errorText: "cancelled by the caller" });
    expect(checkSpy).toHaveBeenCalledTimes(step === "grant check" ? 1 : 0);
    expect(ensureThread).not.toHaveBeenCalled();
  });

  it("a call cancelled during its effort check runs no grant check after it, and sends no turn", async () => {
    const runner = await makeRunner("resume-then-turn");
    const d = await deps(...REPLY_THREADS);
    const cancel = new AbortController();
    const check = vi.spyOn(d.grants, "check");
    let checksAtCancel = -1;
    vi.spyOn(runner, "supportedEfforts").mockImplementation(async () => {
      cancel.abort();
      checksAtCancel = check.mock.calls.length;
      return { model: "m1", efforts: ["low"] };
    });
    const runTurn = vi.spyOn(runner, "runTurn");
    const tool = createCodexReplyTool(runner, d);

    const result = await tool.handler({ ...defaultReplyInput, threadId: "old-thread", effort: "low" }, asExtra({ ...fakeExtra(), signal: cancel.signal }));

    expect(result.isError).toBe(true);
    expect(checksAtCancel).toBeGreaterThan(0);
    expect(check).toHaveBeenCalledTimes(checksAtCancel);
    expect((await runTurn.mock.results[0].value.catch((e: Error) => e.message))).toBe("cancelled by the caller");
  });

  it("passes the call's abort signal to the effort lookup", async () => {
    const runner = await makeRunner("happy");
    const supportedEfforts = vi.spyOn(runner, "supportedEfforts").mockResolvedValue(undefined);
    const tool = createCodexTool(runner, await deps());
    const cancel = new AbortController();

    await tool.handler({ ...defaultCodexInput, effort: "low" }, asExtra({ ...fakeExtra(), signal: cancel.signal }));

    expect(supportedEfforts.mock.calls[0][1]).toBe(cancel.signal);
  });

  it("a call already cancelled checks no grant and touches no thread", async () => {
    const runner = await makeRunner("resume-then-turn");
    const d = await deps(...REPLY_THREADS);
    const check = vi.spyOn(d.grants, "check");
    const ensureThread = vi.spyOn(runner, "ensureThread");
    const tool = createCodexReplyTool(runner, d);
    const cancel = new AbortController();
    cancel.abort();

    const result = await tool.handler({ ...defaultReplyInput, threadId: "old-thread" }, asExtra({ ...fakeExtra(), signal: cancel.signal }));

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ threadId: "old-thread", errorText: "cancelled by the caller" });
    expect(check).not.toHaveBeenCalled();
    expect(ensureThread).not.toHaveBeenCalled();
  });

  it("passes model and effort on turn/start when given, and omits both keys when not", async () => {
    const cases = [
      { input: { model: "m1", effort: "low" }, sent: { model: "m1", effort: "low" } },
      { input: {}, sent: {} },
    ];
    for (const { input, sent } of cases) {
      const runner = await makeRunner("effort-validation");
      const tool = createCodexReplyTool(runner, await deps(...REPLY_THREADS));
      const client = clients[clients.length - 1];
      // the resume is echoed too; wait for the turn's echo
      const echo = new Promise<{ receivedTurnStart: Record<string, unknown> }>((resolve) => {
        const off = client.on("test/echo", (params) => {
          const p = params as { receivedTurnStart?: Record<string, unknown> };
          if (p.receivedTurnStart === undefined) return;
          off();
          resolve({ receivedTurnStart: p.receivedTurnStart });
        });
      });

      const result = await tool.handler({ ...defaultReplyInput, threadId: "old-thread", ...input }, asExtra(fakeExtra()));
      const { receivedTurnStart } = await echo;

      expect(result.isError).toBeFalsy();
      expect({ model: receivedTurnStart.model, effort: receivedTurnStart.effort }).toEqual({
        model: (sent as { model?: string }).model,
        effort: (sent as { effort?: string }).effort,
      });
      expect("model" in receivedTurnStart).toBe("model" in sent);
      expect("effort" in receivedTurnStart).toBe("effort" in sent);
    }
  });

  it("honors the deprecated conversationId alias when threadId is absent", async () => {
    const runner = await makeRunner("resume-then-turn");
    const tool = createCodexReplyTool(runner, await deps(...REPLY_THREADS));

    const result = await tool.handler({ ...defaultReplyInput, conversationId: "legacy-thread" }, asExtra(fakeExtra()));

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ threadId: "legacy-thread" });
  });

  it("rejects a call with neither threadId nor conversationId via zod validation, without crashing", async () => {
    const runner = { startThread: vi.fn(), ensureThread: vi.fn(), runTurn: vi.fn() } as unknown as TurnRunnerLike;
    const tool = createCodexReplyTool(runner, await deps(...REPLY_THREADS));

    const parsed = tool.inputSchema.safeParse({ prompt: "hi" });

    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(String(parsed.error)).toMatch(/threadId \(or the deprecated conversationId\) is required/);
    }
  });

  it("calls ensureThread for a threadId unknown to this process, and resolves via thread/resume without error", async () => {
    const runner = await makeRunner("resume-then-turn");
    const tool = createCodexReplyTool(runner, await deps(...REPLY_THREADS));

    const result = await tool.handler({ ...defaultReplyInput, threadId: "never-seen-before" }, asExtra(fakeExtra()));

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ threadId: "never-seen-before" });
  });

  it("ensureThread rejecting (thread/resume itself returns a JSON-RPC error) -> isError:true with a sensible message", async () => {
    const runner = await makeRunner("resume-error");
    const tool = createCodexReplyTool(runner, await deps(...REPLY_THREADS));

    const result = await tool.handler({ ...defaultReplyInput, threadId: "old-thread" }, asExtra(fakeExtra()));

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ threadId: "old-thread", errorText: "thread resume failed", content: "thread resume failed" });
    expect((result.content[0] as { text: string }).text).toMatch(/thread resume failed/);
  });

  it("runTurn rejecting (turn/start errors after a successful resume) still reports structuredContent.threadId", async () => {
    const runner = await makeRunner("resume-then-turn-start-error");
    const tool = createCodexReplyTool(runner, await deps(...REPLY_THREADS));

    const result = await tool.handler({ ...defaultReplyInput, threadId: "old-thread" }, asExtra(fakeExtra()));

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ threadId: "old-thread", errorText: "turn start failed", content: "turn start failed" });
    expect((result.content[0] as { text: string }).text).toMatch(/turn start failed/);
  });
});

describe("effort validation", () => {
  // codex stores whatever effort it's given without checking, then every later turn on that
  // thread fails at the model API until a valid value is sent (confirmed live on 0.160.0 with
  // "turbo"). so an effort the target model doesn't advertise is rejected before anything is sent.
  function turnStartSent(scenarioClient: AppServerClient): { sent: boolean; resumed: boolean } {
    const state = { sent: false, resumed: false };
    scenarioClient.on("test/echo", (params) => {
      if ((params as { receivedResume?: unknown }).receivedResume !== undefined) state.resumed = true;
      else state.sent = true;
    });
    return state;
  }

  it("codex: rejects an effort the thread's model doesn't support, without sending a turn", async () => {
    const runner = await makeRunner("effort-validation");
    const turn = turnStartSent(clients[clients.length - 1]);
    const tool = createCodexTool(runner, await deps());

    const result = await tool.handler({ ...defaultCodexInput, effort: "turbo" }, asExtra(fakeExtra()));

    expect(result.isError).toBe(true);
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain("turbo");
    expect(text).toContain("m1");
    expect(text).toContain("low, high");
    expect(turn.sent).toBe(false);
    // the thread was already created; hand back its id so the caller can reuse it
    expect(result.structuredContent).toMatchObject({ threadId: "t1" });
  });

  it("codex: lets a supported effort through", async () => {
    const runner = await makeRunner("effort-validation");
    const turn = turnStartSent(clients[clients.length - 1]);
    const tool = createCodexTool(runner, await deps());

    const result = await tool.handler({ ...defaultCodexInput, effort: "high" }, asExtra(fakeExtra()));

    expect(result.isError).toBeFalsy();
    expect(turn.sent).toBe(true);
  });

  it("codex-reply: checks effort against an explicit model override", async () => {
    const logFile = join(mkdtempSync(join(tmpdir(), "tools-effort-")), "app-server.log");
    const runner = await makeRunner("effort-validation", { FAKE_LOG: logFile });
    const turn = turnStartSent(clients[clients.length - 1]);
    const tool = createCodexReplyTool(runner, await deps(...REPLY_THREADS));

    const result = await tool.handler(
      { ...defaultReplyInput, threadId: "old", model: "m1", effort: "max" },
      asExtra(fakeExtra()),
    );

    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain("max");
    expect(turn.sent).toBe(false);
    // the check runs after the resume, so a refused reply releases the thread it loaded (issue #3)
    expect(turn.resumed).toBe(true);
    await vi.waitFor(() => expect(readFileSync(logFile, "utf8")).toContain("thread/unsubscribe"));
    // the error stays visible to a caller that reads only structuredContent
    expect(result.structuredContent).toMatchObject({ threadId: "old", content: (result.content[0] as { text: string }).text });
  });

  it("codex-reply: checks effort against the thread's current model when no model is given", async () => {
    const runner = await makeRunner("effort-validation");
    const turn = turnStartSent(clients[clients.length - 1]);
    const tool = createCodexReplyTool(runner, await deps(...REPLY_THREADS));

    const rejected = await tool.handler({ ...defaultReplyInput, threadId: "old", effort: "turbo" }, asExtra(fakeExtra()));
    expect(rejected.isError).toBe(true);
    expect(turn.sent).toBe(false);

    const accepted = await tool.handler({ ...defaultReplyInput, threadId: "old", effort: "low" }, asExtra(fakeExtra()));
    expect(accepted.isError).toBeFalsy();
    expect(turn.sent).toBe(true);
  });

  it("does not block a model codex doesn't list, so validation can't lock out new models", async () => {
    const runner = await makeRunner("effort-validation");
    const turn = turnStartSent(clients[clients.length - 1]);
    const tool = createCodexReplyTool(runner, await deps(...REPLY_THREADS));

    const result = await tool.handler(
      { ...defaultReplyInput, threadId: "old", model: "brand-new-model", effort: "turbo" },
      asExtra(fakeExtra()),
    );

    expect(result.isError).toBeFalsy();
    expect(turn.sent).toBe(true);
  });
});
