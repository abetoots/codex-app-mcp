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

## 30-minute soak through the real bridge (2026-12-08)

[soak.mjs](soak.mjs) drives the built `dist/index.js` over MCP stdio, as Claude Code does, so every thread gets its delegation ticket and `claude` delegate. A warm-up call, then a 90 s wait for that thread to unload, gives the baseline. Then for 30 minutes it makes one call a minute: a new `codex` thread, then a `codex-reply` on it. Every 15 s it counts the processes under the bridge. Log: [soak.log](soak.log).

| Check | Result |
|---|---|
| Processes back at baseline after the run | Yes: baseline 1 (app-server), final 1, no zombies. |
| No growth over 30 minutes | Yes: 2–3 processes for the whole run, except 4 samples at 9 right after the timed-out call below, while that thread was still loaded and the next thread's MCP servers were starting. |
| Calls answered | 30 of 31. The script prints FAIL because of the one timeout. |

Since this run, the script's verdict also requires that the second half's median count is no higher than the first half's (this run: 3 and 3; its peak of 9 was the brief spike described below), and it exits 1 on FAIL. A failed warm-up call also fails the run, and a call counts as answered only if its reply carries the token it was asked to repeat. Every call is sampled at least once, and both halves must have samples. One limit remains: the baseline is taken after the warm-up, so a process the warm-up itself leaked counts as baseline.

The one failure, call 25, was a `codex-reply` that hit the 120 s timeout. Every reply came 63.4–63.6 s after its thread's previous turn, so every reply resumed a thread app-server had just unloaded, and 14 of 15 answered normally. Codex's own log (`~/.codex/logs_2.sqlite`) shows the failed reply reaching the same point as the healthy ones: unload at 01:13:32–34, resume at 01:13:35–36, turn input dispatched at 01:13:37. After that, the healthy replies get model stream events (`codex_core::stream_events_utils`) within about a second. The failed one got none until the bridge's interrupt at 01:15:36. So this was a model request that stalled upstream, not the bridge and not the unload race. The bridge handled it as designed: it interrupted at the deadline, returned `interrupted` ("turn was interrupted after timeout"), and the next calls worked.

## The soak again, on the reviewed code (2026-12-08, 11f7512)

The same script, re-run after the gauntlet's cancellation, hold and stdout-decoding changes, with its stricter verdict. It also now finds `dist/index.js` from its own location, so `<cwd>` can be any directory; it resolves `<cwd>` to an absolute path; and it passes `CODEX_BIN` through, so a dry run can use the fake app-server (without it, the soak runs the real codex). Log: [soak-11f7512.log](soak-11f7512.log).

| Check | Result |
|---|---|
| Processes back at baseline after the run | Yes: baseline 1 (app-server), final 1, no zombies. |
| No growth over 30 minutes | Yes: median 3 in both halves; peak 8, for one call (m27: npm, sh and MainThread processes under a thread's MCP servers), back to 3 at the next. |
| Calls answered | 30 of 30, plus the warm-up, each with its token. |

Verdict: PASS, exit 0.
