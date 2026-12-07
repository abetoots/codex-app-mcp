<!-- codex leg, round on repo issues #2 and #3 plus re-rank, verbatim. thread 01a2500c-c48e-7161-911c-63967033f448 turn 01a25016-d53a-79c1-80c2-b4b1bdb85fbc -->

**#2 — Confirmed, high severity.** I ran the built `createLazyTurnRunner` with a rejecting `initialize()`. The caller caught the original error, then Node 24.22.1 exited **1**. `finally()` creates a second promise that inherits the rejection; `void` leaves it unhandled. This matches the reported bridge crash. [Issue #2](https://github.com/abetoots/codex-app-mcp/issues/2) · [Spawn cleanup](/home/anon/tmp-create-codex-mcp/src/index.ts:50)

**#3 — Confirmed, high severity.** In 0.174.0, `codex exec` sends `thread/unsubscribe` at shutdown. Its response reports subscription status. After the last subscriber leaves and the thread stays inactive for the configured delay (default **60 seconds**), app-server shuts down the thread and its MCP runtime, removes it, then emits `thread/closed`. Upstream’s Unix test checks that another thread’s shared connection survives and fixture processes exit after both unload. [Exec](https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/exec/src/lib.rs#L2344) · [Lifecycle](https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/app-server/src/request_processors/thread_lifecycle.rs) · [Default](https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/core/src/config/mod.rs) · [MCP shutdown](https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/core/src/session/handlers.rs) · [Process-exit test](https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/app-server/tests/suite/v2/mcp_connection_sharing.rs)

**Live check still needed:** verify the reported 3.3 GiB of descendants drain, including npm wrappers, then have `codex-reply` recover context from the rollout and call a ticketed MCP tool. Coordinate unsubscribe with queued replies and invalidate `knownThreadIds` on release; otherwise `ensureThread()` skips resubscription or cold resume. [Issue #3](https://github.com/abetoots/codex-app-mcp/issues/3) · [Resume guard](/home/anon/tmp-create-codex-mcp/src/turn-runner.ts:223)

| Rank | Item | Label | Evidence |
|---|---|---|---|
| 1 | Thread release | **Must** | Observed memory pressure. |
| 2 | Initialization rejection | **Must** | Reproduced process death. |
| 3 | Answer selector | **Must** | [Can return commentary or discard a real final.](/home/anon/tmp-create-codex-mcp/src/turn-runner.ts:66) |
| 4 | Cold-resume live check | **Must** | Release changes the next reply’s execution path. |
| 5 | `turn/start` deadline | **Should** | [Timer starts after acknowledgement.](/home/anon/tmp-create-codex-mcp/src/turn-runner.ts:379) |
| 6 | Interrupted error | **Should** | [Failure surfaces with the wrong reason.](/home/anon/tmp-create-codex-mcp/src/tools.ts:165) |
| 7 | Housekeeping | **Should** | [README and schema baseline need updating.](/home/anon/tmp-create-codex-mcp/README.md) |

`gh` could not connect. I read both issues through GitHub’s API.
