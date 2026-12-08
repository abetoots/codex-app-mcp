// lighter-touch coverage for src/index.ts: the lazy-spawn/respawn wiring around TurnRunner. this
// only exercises createLazyTurnRunner directly (which is where all of index.ts's non-trivial
// logic lives -- main() itself is just registerTool + connect wiring), so it never goes through
// a real MCP transport or the zod default-filling that only happens via McpServer.registerTool.
// tests/stdio.test.ts covers that: it spawns the actual built entry point and talks MCP over its
// real stdio transport. Task 7's live.smoke.test.ts does neither -- it calls tools.ts directly
// against the real `codex app-server`, bypassing the stdio layer just like this file does.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AppServerClient } from "../src/app-server-client.js";
import type { ThreadSettings } from "../src/turn-runner.js";
import { createLazyTurnRunner } from "../src/index.js";

const fakeServerPath = fileURLToPath(new URL("./fake-app-server.mjs", import.meta.url));
const readOnlySettings: ThreadSettings = { approvalPolicy: "never", sandbox: "read-only", cwd: "/tmp/x" };

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const clients: AppServerClient[] = [];
afterEach(() => {
  for (const client of clients.splice(0)) client.close();
});

function makeClient(scenario: string, env: Record<string, string> = {}): AppServerClient {
  const client = new AppServerClient({
    command: process.execPath,
    args: [fakeServerPath],
    env: { ...process.env, FAKE_SCENARIO: scenario, ...env },
  });
  clients.push(client);
  return client;
}

describe("createLazyTurnRunner", () => {
  it("does not spawn a client until the first call", () => {
    let spawnCount = 0;
    createLazyTurnRunner({
      createClient: () => {
        spawnCount++;
        return makeClient("happy");
      },
    });

    expect(spawnCount).toBe(0);
  });

  it("spawns exactly one client for the first call, and reuses it for a subsequent call on the same thread", async () => {
    let spawnCount = 0;
    const lazy = createLazyTurnRunner({
      createClient: () => {
        spawnCount++;
        return makeClient("slow-then-done");
      },
    });

    const { threadId } = await lazy.startThread(readOnlySettings);
    expect(spawnCount).toBe(1);

    const result = await lazy.runTurn(threadId, "turn1");
    expect(result.status).toBe("completed");
    expect(spawnCount).toBe(1); // still the same child
  });

  it("respawns a fresh client on the next call after the previous child exits", async () => {
    let spawnCount = 0;
    const lazy = createLazyTurnRunner({
      createClient: () => {
        spawnCount++;
        // this scenario accepts turn/start then exits before completing the turn
        return makeClient("exit-after-turn-start");
      },
    });

    const { threadId } = await lazy.startThread(readOnlySettings);
    expect(spawnCount).toBe(1);

    await expect(lazy.runTurn(threadId, "hi")).rejects.toMatchObject({ name: "AppServerExited" });

    // the dead client's onExit handler clears the cached session synchronously, so the very next
    // call should spawn a brand new client rather than reusing (or hanging on) the dead one
    await lazy.startThread(readOnlySettings);
    expect(spawnCount).toBe(2);
  });

  // issue #2: a rejected spawn used to leave an unhandled rejection behind, which exits node
  it("a spawn whose initialize() fails rejects its calls without an unhandled rejection, and the next call respawns", async () => {
    const unhandled: unknown[] = [];
    const record = (reason: unknown): void => void unhandled.push(reason);
    process.on("unhandledRejection", record);
    try {
      let spawnCount = 0;
      const lazy = createLazyTurnRunner({
        createClient: () => {
          spawnCount++;
          // the first child can't even start, as when the codex binary is mid-reinstall
          if (spawnCount === 1) {
            const broken = new AppServerClient({ command: "/nonexistent/codex-app-mcp-test-binary" });
            clients.push(broken);
            return broken;
          }
          return makeClient("happy");
        },
      });

      const both = await Promise.allSettled([lazy.startThread(readOnlySettings), lazy.startThread(readOnlySettings)]);
      expect(both.map((r) => r.status)).toEqual(["rejected", "rejected"]);
      expect(both.map((r) => (r as PromiseRejectedResult).reason.name)).toEqual(["AppServerExited", "AppServerExited"]);
      expect(spawnCount).toBe(1);
      // one macrotask turn is enough for node to report a stray rejection
      await new Promise((r) => setImmediate(r));
      expect(unhandled).toEqual([]);

      await expect(lazy.startThread(readOnlySettings)).resolves.toEqual({ threadId: "t1" });
      expect(spawnCount).toBe(2);
    } finally {
      process.off("unhandledRejection", record);
    }
  });

  it("a spawn whose initialize() is refused stops that child, and respawns only once it is gone", async () => {
    // answers initialize with an error naming its pid, then lingers, ignoring SIGTERM
    const script = `trap '' TERM; read -r line; echo '{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"refused","data":{"pid":'$$'}}}'; while :; do sleep 0.05; done`;
    let firstAliveAtRespawn: boolean | undefined;
    let firstPid: number | undefined;
    let spawnCount = 0;
    const lazy = createLazyTurnRunner({
      createClient: () => {
        spawnCount++;
        if (spawnCount === 1) {
          const refusing = new AppServerClient({ command: "/bin/sh", args: ["-c", script] });
          clients.push(refusing);
          return refusing;
        }
        firstAliveAtRespawn = isAlive(firstPid as number);
        return makeClient("happy");
      },
    });

    const refused = await lazy.startThread(readOnlySettings).catch((err: { data?: { pid: number } }) => err);
    firstPid = (refused as { data?: { pid: number } }).data?.pid;
    expect(firstPid).toBeTypeOf("number");

    await expect(lazy.startThread(readOnlySettings)).resolves.toEqual({ threadId: "t1" });
    expect(firstAliveAtRespawn).toBe(false);
  });

  it("discarding a thread with no app-server running spawns none", async () => {
    let spawnCount = 0;
    const lazy = createLazyTurnRunner({
      createClient: () => {
        spawnCount++;
        return makeClient("happy");
      },
    });

    await lazy.discardThread("t1");

    expect(spawnCount).toBe(0);
  });

  it("a thread's ensureThread settings survive a respawn between ensureThread and runTurn", async () => {
    const logFile = join(mkdtempSync(join(tmpdir(), "index-test-")), "app-server.log");
    const made: AppServerClient[] = [];
    const lazy = createLazyTurnRunner({
      createClient: () => {
        made.push(makeClient("binding-log", { FAKE_LOG: logFile }));
        return made[made.length - 1];
      },
    });
    await lazy.ensureThread("old", { cwd: "/tmp/x", approvalPolicy: "never", sandbox: "read-only" });
    await new Promise<void>((r) => {
      made[0].onExit(() => r());
      made[0].close();
    });

    expect((await lazy.runTurn("old", "hi")).text).toBe("hi");

    expect(made).toHaveLength(2);
    const methods = (): string[] => readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).method).filter((m: string) => m !== "test/env");
    // the release goes out after the result; wait for the fake to log it
    await vi.waitFor(() => expect(methods()).toContain("thread/unsubscribe"), { timeout: 2000 });
    expect(methods()).toEqual(["thread/resume", "turn/start", "thread/unsubscribe"]);
  });

  it("a call made while the app-server is shutting down after a lost transport waits for it, then respawns", async () => {
    // answers initialize, closes stdout, then lingers ignoring SIGTERM, so it takes the full
    // escalation to SIGKILL to go
    const script = `trap '' TERM; read -r line; echo '{"jsonrpc":"2.0","id":1,"result":{}}'; exec 1>&-; while :; do sleep 0.05; done`;
    let spawnCount = 0;
    const lazy = createLazyTurnRunner({
      createClient: () => {
        spawnCount++;
        if (spawnCount > 1) return makeClient("happy");
        const lost = new AppServerClient({ command: "/bin/sh", args: ["-c", script] });
        clients.push(lost);
        return lost;
      },
    });
    const first = lazy.startThread(readOnlySettings);
    first.catch(() => undefined);
    await new Promise((r) => setTimeout(r, 100));

    await expect(lazy.startThread(readOnlySettings)).resolves.toEqual({ threadId: "t1" });

    await expect(first).rejects.toMatchObject({ name: "AppServerExited" });
    expect(spawnCount).toBe(2);
  });

  it("passes the stored settings, but no model, through to thread/resume, and beforeStart to the turn", async () => {
    const logFile = join(mkdtempSync(join(tmpdir(), "index-test-")), "app-server.log");
    const lazy = createLazyTurnRunner({ createClient: () => makeClient("binding-log", { FAKE_LOG: logFile }) });
    let before = 0;

    await lazy.ensureThread("old", { cwd: "/tmp/x", approvalPolicy: "on-request", sandbox: "workspace-write", model: "mA" });
    await lazy.runTurn("old", "hi", { beforeStart: async () => void (before += 1) });

    const resume = readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((l) => l.method === "thread/resume");
    expect(resume.params).toMatchObject({ threadId: "old", cwd: "/tmp/x", sandbox: "workspace-write" });
    expect(resume.params.model).toBeUndefined();
    expect(before).toBe(1);
  });
});
