// live end-to-end smoke test against the REAL `codex app-server` child process -- no fake
// server here. skipped unless CODEX_LIVE=1 is set, so `npm test` stays fast and offline. run
// with `CODEX_LIVE=1 npx vitest run tests/live.smoke.test.ts` (or `bin/smoke.sh`) after every
// `codex update` to catch app-server protocol drift.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AppServerClient } from "../src/app-server-client.js";
import { BindingStore } from "../src/thread-binding.js";
import { TurnRunner } from "../src/turn-runner.js";
import { createCodexReplyTool, createCodexTool } from "../src/tools.js";

const LIVE_TIMEOUT_MS = 30_000;
// a turn that calls an MCP tool takes longer than a one-word reply
const LIVE_TOOL_TIMEOUT_MS = 300_000;

// an allow-all grant checker: these tests are about the app-server protocol, not the checker
const allowAllGrants = {
  check: async () => ({
    allowed: true,
    reason: "no-project",
    project: null,
    grantRevision: null,
    expiresAt: null,
    roots: [],
    effectiveHash: "h0",
  }),
};
const toolExtra = { sendNotification: async () => {} };

// tracked so afterEach can close every client this file spawns, even ones from a test that
// throws partway through -- no orphaned `codex app-server` processes left behind.
const clients: AppServerClient[] = [];

function spawnClient(): AppServerClient {
  const client = new AppServerClient({
    command: process.env.CODEX_BIN ?? "codex",
    args: ["app-server", "--stdio"],
  });
  clients.push(client);
  return client;
}

afterEach(() => {
  for (const client of clients.splice(0)) client.close();
  vi.unstubAllEnvs();
});

// a restart: the old app-server must be gone before the new one resumes its threads, or the
// resume fails with "thread ... already has an active writer"
function closeAndWait(client: AppServerClient): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("the old app-server did not exit within 10 s")), 10_000);
    client.onExit(() => {
      clearTimeout(timer);
      resolve();
    });
    client.close();
  });
}

describe.skipIf(process.env.CODEX_LIVE !== "1")("live smoke: real codex app-server", () => {
  it(
    "starts a thread, replies, continues same-process, and resumes cross-process",
    async () => {
      // 1-2: fresh client + turn runner, new thread, first turn
      const client1 = spawnClient();
      await client1.initialize();
      const runner1 = new TurnRunner(client1);

      const { threadId } = await runner1.startThread({
        sandbox: "read-only",
        approvalPolicy: "never",
        cwd: process.cwd(),
      });
      expect(threadId).toBeTruthy();

      // 3: first turn -- explicit instruction, lenient on trailing punctuation
      const first = await runner1.runTurn(threadId, "Reply with exactly: pong");
      expect(first.status).toBe("completed");
      expect(first.text.trim().toLowerCase().replace(/[.!]+$/, "")).toBe("pong");

      // 4: same-process continuation -- same runner, same thread
      const second = await runner1.runTurn(threadId, "What did you just say? Reply with just that word.");
      expect(second.status).toBe("completed");
      expect(second.text.toLowerCase()).toContain("pong");

      // 5: close client1, spawn a brand new client+runner (simulating a process restart),
      // ensureThread() should thread/resume rather than thread/start, and continuation
      // must still work across that boundary.
      await closeAndWait(client1);

      const client2 = spawnClient();
      await client2.initialize();
      const runner2 = new TurnRunner(client2);

      await runner2.ensureThread(threadId, { approvalPolicy: "never", sandbox: "read-only" });
      const third = await runner2.runTurn(threadId, "What did you just say? Reply with just that word.");
      expect(third.status).toBe("completed");
      expect(third.text.toLowerCase()).toContain("pong");
    },
    LIVE_TIMEOUT_MS,
  );

  it(
    "exercises the tools.ts handler end-to-end against the real app-server",
    async () => {
      // 6: the actual MCP tool contract, not just TurnRunner directly
      const client = spawnClient();
      await client.initialize();
      const runner = new TurnRunner(client);
      const tool = createCodexTool(runner, {
        bindings: new BindingStore(join(mkdtempSync(join(tmpdir(), "live-smoke-")), "bindings")),
        grants: allowAllGrants,
      });

      // tool.handler is called directly (not through the MCP server), so zod defaults are
      // not applied automatically -- supply the fully-populated shape ourselves, matching
      // the same pattern tests/tools.test.ts uses against the fake server.
      const input = {
        prompt: "Reply with exactly: pong",
        model: undefined,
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
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await tool.handler(input, toolExtra as any);

      expect(result.isError).toBeFalsy();
      const text = (result.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
      expect(text.toLowerCase()).toContain("pong");
      expect(result.structuredContent).toBeDefined();
      expect((result.structuredContent as { threadId?: string }).threadId).toBeTruthy();
      expect((result.structuredContent as { status?: string }).status).toBe("completed");
    },
    LIVE_TIMEOUT_MS,
  );
  // item 4 of the 2026-12-07 reground: every reply after a release (or a restart) resumes the
  // thread cold, with the delegation ticket re-injected through config.mcp_servers. this proves
  // the ticketed `claude` tool is there and holds the ticket after such a resume. the call is
  // made with cwd "/" so the delegate refuses it at its path check: no Claude run, no ticket
  // unit spent, but its receipt records our ticket's hash, which it only does once the ticket
  // passed `show`.
  it(
    "a cold-resumed reply reaches the ticketed claude tool and returns an exact token in both result fields",
    async () => {
      // vitest.config.ts points every test at a missing ticket helper; this opt-in live test
      // needs the real one, to issue the ticket it checks
      vi.stubEnv("AI_DELEGATION_TICKET_HELPER", join(homedir(), "ai-cli-sync", "bin", "delegation-ticket"));
      const bindings = new BindingStore(join(mkdtempSync(join(tmpdir(), "live-cold-")), "bindings"));
      const deps = { bindings, grants: allowAllGrants };
      // the delegate's default receipts file: the injected server gets only the ticket in its
      // env, so a CLAUDE_DELEGATE_STATE_DIR set here would never reach it
      const receipts = join(homedir(), ".local", "state", "claude-delegate", "receipts.jsonl");
      const receiptLines = (): string[] => (existsSync(receipts) ? readFileSync(receipts, "utf8").split("\n").filter(Boolean) : []);

      const client1 = spawnClient();
      await client1.initialize();
      const codex = createCodexTool(new TurnRunner(client1), deps);
      const started = await codex.handler(
        {
          prompt: "Reply with exactly: pong",
          model: undefined,
          profile: undefined,
          cwd: process.cwd(),
          grant: undefined,
          effort: "low",
          "approval-policy": "never" as const,
          sandbox: "read-only" as const,
          config: undefined,
          "base-instructions": undefined,
          "developer-instructions": undefined,
          "compact-prompt": undefined,
          "timeout-seconds": 60,
        },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        toolExtra as any,
      );
      expect(started.isError).toBeFalsy();
      const threadId = (started.structuredContent as { threadId: string }).threadId;
      const ticketId = (await bindings.load(threadId))?.ticketId;
      expect(ticketId, "the start was issued a delegation ticket").toMatch(/^[0-9a-f]{32}$/);

      // a restart: nothing of the first app-server survives, so the reply must resume cold
      await closeAndWait(client1);
      const client2 = spawnClient();
      await client2.initialize();
      const reply = createCodexReplyTool(new TurnRunner(client2), deps);
      const token = `TOKEN-${randomBytes(6).toString("hex")}`;
      // counted here, so only the reply's own tool call can produce the receipt checked below
      const receiptCount = receiptLines().length;
      const result = await reply.handler(
        {
          threadId,
          conversationId: undefined,
          prompt:
            'Call the `claude` MCP tool exactly once, with prompt "ping" and cwd "/". It will be refused; ' +
            `that is expected and fine. Then reply with exactly ${token} and nothing else.`,
          cwd: undefined,
          model: undefined,
          effort: "low",
          "timeout-seconds": 150,
        },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        toolExtra as any,
      );

      expect(result.isError).toBeFalsy();
      expect((result.content as Array<{ text: string }>)[0]?.text).toContain(token);
      expect((result.structuredContent as { content?: string }).content).toContain(token);
      const fresh = receiptLines().slice(receiptCount).map((l) => JSON.parse(l));
      const ticketHash = createHash("sha256").update(ticketId as string).digest("hex");
      expect(fresh).toContainEqual(expect.objectContaining({ status: "refused", reason: "outside-parent", ticket_hash: ticketHash }));
    },
    LIVE_TOOL_TIMEOUT_MS,
  );
});
