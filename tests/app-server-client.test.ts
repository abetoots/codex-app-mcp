import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AppServerClient, AppServerExited, AppServerRpcError } from "../src/app-server-client.js";
import { CLIENT_REQUESTS, SERVER_NOTIFICATIONS, SERVER_REQUESTS } from "../src/protocol.js";
import { clientRequests } from "./fixtures/app-server.js";

const fakeServerPath = fileURLToPath(new URL("./fake-app-server.mjs", import.meta.url));

function makeClient(scenario: string): AppServerClient {
  return new AppServerClient({
    command: process.execPath,
    args: [fakeServerPath],
    env: { ...process.env, FAKE_SCENARIO: scenario },
  });
}

// resolves with the params of the next notification for `method`, set up
// synchronously so it can't miss a notification that fires before it's awaited
function waitForNotification(client: AppServerClient, method: string): Promise<unknown> {
  return new Promise((resolve) => {
    const unsubscribe = client.on(method, (params) => {
      unsubscribe();
      resolve(params);
    });
  });
}

const clients: AppServerClient[] = [];
function tracked(scenario: string): AppServerClient {
  const client = makeClient(scenario);
  clients.push(client);
  return client;
}

afterEach(() => {
  for (const client of clients.splice(0)) client.close();
});

describe("AppServerClient", () => {
  it("initialize() completes the handshake against the happy scenario", async () => {
    const client = tracked("happy");
    const result = await client.initialize();
    expect(result).toMatchObject({ platformOs: "linux" });
  });

  it("request() resolves with the response result for a matching id", async () => {
    const client = tracked("happy");
    await client.initialize();
    const result = await client.request(CLIENT_REQUESTS.threadStart, clientRequests.threadStart.params);
    expect(result).toEqual({ thread: { id: "t1" } });
  });

  it("request() rejects with AppServerRpcError when the server returns an error", async () => {
    const client = tracked("rpc-error");
    await client.initialize();
    await expect(client.request(CLIENT_REQUESTS.threadStart, clientRequests.threadStart.params)).rejects.toMatchObject(
      {
        name: "AppServerRpcError",
        code: -32000,
        message: "thread start failed",
      },
    );
  });

  it("request() rejection carries an AppServerRpcError instance with .data", async () => {
    const client = tracked("rpc-error");
    await client.initialize();
    await expect(
      client.request(CLIENT_REQUESTS.threadStart, clientRequests.threadStart.params),
    ).rejects.toBeInstanceOf(AppServerRpcError);
  });

  it("on(method, handler) receives notifications, and the returned unsubscribe stops delivery", async () => {
    const client = tracked("happy");
    await client.initialize();
    await client.request(CLIENT_REQUESTS.threadStart, clientRequests.threadStart.params);

    const stillSubscribed: unknown[] = [];
    const unsubscribedCalls: unknown[] = [];
    client.on(SERVER_NOTIFICATIONS.turnStarted, (params) => stillSubscribed.push(params));
    const unsubscribe = client.on(SERVER_NOTIFICATIONS.turnStarted, (params) => unsubscribedCalls.push(params));
    unsubscribe();

    const completed = waitForNotification(client, SERVER_NOTIFICATIONS.turnCompleted);
    await client.request(CLIENT_REQUESTS.turnStart, clientRequests.turnStart.params);
    await completed;

    expect(stillSubscribed.length).toBe(1);
    expect(unsubscribedCalls.length).toBe(0);
  });

  it("onServerRequest: a resolving handler answers the server's request with {result}", async () => {
    const client = tracked("approval-request");
    await client.initialize();
    await client.request(CLIENT_REQUESTS.threadStart, clientRequests.threadStart.params);

    const decision = { decision: "decline" };
    client.onServerRequest((method) => {
      expect(method).toBe(SERVER_REQUESTS.commandExecutionApproval);
      return decision;
    });

    const echo = waitForNotification(client, "test/echo");
    await client.request(CLIENT_REQUESTS.turnStart, clientRequests.turnStart.params);
    const params = (await echo) as { receivedResult: unknown; receivedError: unknown };

    expect(params.receivedError).toBeNull();
    expect(params.receivedResult).toEqual(decision);
  });

  it("an unhandled server request gets an automatic -32601 response", async () => {
    const client = tracked("unknown-server-request");
    await client.initialize();
    await client.request(CLIENT_REQUESTS.threadStart, clientRequests.threadStart.params);

    // no onServerRequest handler registered at all

    const echo = waitForNotification(client, "test/echo");
    await client.request(CLIENT_REQUESTS.turnStart, clientRequests.turnStart.params);
    const params = (await echo) as { receivedResult: unknown; receivedError: { code: number; message: string } };

    expect(params.receivedResult).toBeNull();
    expect(params.receivedError).toMatchObject({ code: -32601 });
    expect(params.receivedError.message).toContain("some/unknown/method");
  });

  it("a handler returning undefined also gets an automatic -32601 response", async () => {
    const client = tracked("unknown-server-request");
    await client.initialize();
    await client.request(CLIENT_REQUESTS.threadStart, clientRequests.threadStart.params);

    client.onServerRequest(() => undefined);

    const echo = waitForNotification(client, "test/echo");
    await client.request(CLIENT_REQUESTS.turnStart, clientRequests.turnStart.params);
    const params = (await echo) as { receivedError: { code: number } };

    expect(params.receivedError).toMatchObject({ code: -32601 });
  });

  it("child exit rejects pending requests with AppServerExited and notifies onExit", async () => {
    const client = tracked("exit-mid-turn");
    await client.initialize();
    await client.request(CLIENT_REQUESTS.threadStart, clientRequests.threadStart.params);

    const exited = new Promise((resolve) => client.onExit(resolve));

    await expect(client.request(CLIENT_REQUESTS.turnStart, clientRequests.turnStart.params)).rejects.toBeInstanceOf(
      AppServerExited,
    );

    const err = await exited;
    expect(err).toBeInstanceOf(AppServerExited);
  });

  // issue #2, second path: a child that stops reading (e.g. it is exiting) makes our next write
  // fail with EPIPE on its stdin, an 'error' event that used to go unhandled and exit node
  it("a write to a child that closed its stdin rejects pending requests, stops the child, and doesn't crash", async () => {
    // reads initialize, closes its stdin, says so, then stays alive until killed. a shell, not
    // node: a node child that closes fd 0 under libuv stops dying on SIGTERM
    const script = `read -r line; exec 0<&-; echo '{"jsonrpc":"2.0","method":"test/stdinClosed","params":{"pid":'$$'}}'; exec sleep 30`;
    const client = new AppServerClient({ command: "/bin/sh", args: ["-c", script] });
    clients.push(client);
    const closed = waitForNotification(client, "test/stdinClosed") as Promise<{ pid: number }>;
    const init = client.initialize();
    init.catch(() => undefined);
    const { pid } = await closed;

    client.notify("initialized");

    await expect(init).rejects.toBeInstanceOf(AppServerExited);
    const isAlive = (): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    await vi.waitFor(() => expect(isAlive()).toBe(false), { timeout: 2000 });
  });

  it("a broken stdin rejects pending requests at once, even from a child that ignores SIGTERM", async () => {
    // as above, but the child ignores SIGTERM and lives 3 s: only the EPIPE can end the wait
    const script = `trap '' TERM; read -r line; exec 0<&-; echo '{"jsonrpc":"2.0","method":"test/stdinClosed","params":{}}'; exec sleep 3`;
    const client = new AppServerClient({ command: "/bin/sh", args: ["-c", script] });
    clients.push(client);
    const closed = waitForNotification(client, "test/stdinClosed");
    const init = client.initialize();
    init.catch(() => undefined);
    await closed;
    const started = Date.now();

    client.notify("initialized");

    await expect(init).rejects.toBeInstanceOf(AppServerExited);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("queues requests issued before initialize() resolves and resolves them after the handshake", async () => {
    const client = tracked("happy");
    const initializePromise = client.initialize();
    const threadStartPromise = client.request(CLIENT_REQUESTS.threadStart, clientRequests.threadStart.params);

    await initializePromise;
    const result = await threadStartPromise;

    expect(result).toEqual({ thread: { id: "t1" } });
  });

  it("a throwing onSettled callback rejects the request instead of crashing the client", async () => {
    const client = tracked("happy");
    await client.initialize();
    const boom = new Error("onSettled boom");

    await expect(
      client.request(CLIENT_REQUESTS.threadStart, clientRequests.threadStart.params, () => {
        throw boom;
      }),
    ).rejects.toBe(boom);

    // the onStdoutData loop and this.pending map must still be intact afterward -- the next
    // request the "happy" scenario actually expects (turn/start) must still succeed normally.
    const result = await client.request(CLIENT_REQUESTS.turnStart, clientRequests.turnStart.params);
    expect(result).toEqual({ turn: { id: "u1" } });
  });
});
