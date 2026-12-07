# Probe: `thread/unsubscribe` on codex-cli 0.174.0 (2026-12-07)

Run live against the real `codex app-server --stdio` through `dist/app-server-client.js`, to check the upstream-source reading that item 1 (repo issue #3) rests on. Scripts: [probe-unsubscribe.mjs](probe-unsubscribe.mjs), [probe-race.mjs](probe-race.mjs). Logs: [probe.log](probe.log), [probe-race.log](probe-race.log). "Descendants" walks `ps` down from the app-server pid.

| Question | Result | Evidence |
|---|---|---|
| Does unsubscribe unload an idle thread and stop its MCP children? | Yes. Children stay up ~60 s, are stopped and reaped (0 descendants, 0 zombies), then `thread/status/changed` → `notLoaded` and `thread/closed` arrive (+62 s). | probe.log 15.7 s–85.9 s; probe-race.log 432.8 s–503 s |
| Does a `thread/resume` inside the 60 s window race the unload? | No. A resume at +30 s re-subscribes; the thread stays loaded for 90 s more and the next turn completes. | probe-race.log 9.9 s–432.8 s |
| Does a cold resume after the unload keep history? | Yes. Asked for its first reply, the thread answered `ALPHA`. | probe-race.log 513 s–524.8 s |
| Unsubscribe on an unloaded thread? | Harmless: `{"status":"notLoaded"}`. | probe.log 105.9 s |
| Resume of a thread that never ran a turn? | Fails, `no rollout found`, even while loaded. So the bridge never releases a thread until a turn has started on it or it was resumed. | probe.log 146 s |

Not covered:
- A resume landing in the ~2 s between the unload decision and `thread/closed`. The fix retries `thread/resume` once.
- Whether MCP tools still work after a cold resume. The resumed thread started 1 child against 4 at first start, so the servers may start lazily. Item 4 checks this with a ticketed tool call.
- Turn 2 took 300 s to answer one word. Upstream latency, not related to unsubscribe.

## The fix, live (2026-12-07)

[live-drain.mjs](live-drain.mjs) drives the built `TurnRunner` against codex-cli 0.174.0: three threads with one short turn each, then a reply on the first thread inside its 60 s idle window (26 s after its release in the logged run). Each thread answered correctly. The reply resumed inside the idle window and recalled its earlier answer. Every thread sent `thread/closed` about 60 s after its last turn, and the app-server's descendants fell to 0 with no zombies. Log: [live-drain.log](live-drain.log). The descendant count stayed at 7 while all three threads were loaded, rather than growing per thread, so app-server appears to share some children across threads.
