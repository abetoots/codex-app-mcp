# Reground synthesis: upstream issues and app-server drift, 2026-12-07

Panel: Claude (lead) and Codex (`gpt-6.2-astra` at `high`, resolved from the session's `turn_context`). Each ran `deep-research` independently, followed by one debate round on the disputed claims. Replies, saved verbatim:
- [Claude's findings](claude.md)
- [Codex's findings](codex.md)
- [Codex's debate round](codex-round2.md)
- [Codex's round on repo issues #2 and #3](codex-round3.md)
- [The brief both legs got](brief.md)

## Executive summary

Nothing upstream breaks the bridge on codex-cli 0.174.0, the latest stable release, published 2026-12-04:
- The protocol changes from 0.162.1 are additive for every method we use.
- The set of server-to-client request methods is unchanged.
- `npm test`, which regenerates the schema from 0.174.0, gives 159 passed and 2 skipped.
- A ticketed live start and reply worked through this bridge today.

Upstream, nothing replaced `codex mcp-server`, and `openai/codex-plugin-cc` has been dormant since 2026-07-08. Keep the bridge.

The work is local, and the worst of it was already filed as repo issues #2 and #3, which a late third round folded in:
- per-thread MCP servers are never released (3.3 GiB after 13 h);
- a failed app-server spawn kills the bridge.

The answer selector is the third must-fix. The cold-resume live check becomes must-fix too, because releasing threads sends every later reply down the cold-resume path.

## Consensus findings

Both legs found these independently, from primary sources:

1. **Issue states.**
   - Open with no fix: #25619, #45361, #42252, #36799, #32973.
   - #24536: closed not_planned on 2026-11-29. The maintainer says a missing visible answer is not to be inferred as failure.
   - #16068: closed as a duplicate back on 2026-03-28. The September decision record cited it as live; that is wrong.
   - PR #42993 removed `codex mcp-server`, and nothing restored it, as of 0.176.0-alpha.32.
2. **Protocol, 0.162.1 to 0.174.0.**
   - Added client requests: `feedback/save`, `modelProvider/{list,config/write,default/set}`, `account/securitySetup/read`.
   - Added notifications: `thread/readState/changed`, `thread/search/partial`, `thread/section/changed`.
   - The server-request method set is unchanged. A new opt-in `requiredHumanApproval` capability adds a `humanCommand` approval kind; leave it off.
   - The `required` fields we depend on are unchanged.
   - There is still no native "final answer" field.
   - `codex app-server` is still labelled `[experimental]`.
3. **Keep the empty-completion guard and the `structuredContent.content` mirror.** The missing mirror was the proven cause of the September–October field failures.
4. **Skip:**
   - adopting the new methods;
   - a transport migration;
   - switching to codex-plugin-cc, which has no `codex` / `codex-reply` tool pair and would change callers' interface.

## Debated items and resolution

| Item | Claude | Codex | Resolution |
|---|---|---|---|
| Trailing empty `final_answer` (#57518) | found it; rated should | verified it by replaying through the built runner: returns `text:""` | **Must-fix, merged with the commentary fix** (one selector rule) |
| Commentary-only turn returned as the answer | (missed) | found it and replayed it: returns "Checking now" as completed | **Must-fix.** A false success for a valid event sequence is silently wrong today. Claude accepts this. |
| Unacknowledged `turn/start` has no deadline (the timer starts after the ack); stdout EOF isn't terminal | stdout-EOF half only; rated should, low | found both; first rated must, then should | **Should, fix first among the should items** |
| Interrupted turn's own `turn.error` dropped; labelled "interrupted after timeout" | (missed) | found it; first rated must, then should | **Should** |
| #45361 (config override hangs) applies to our injected `config.mcp_servers` | n/a | flagged it | **Downgraded.** Today's ticketed live start and reply on 0.174.0 worked. Still unverified: `codex-reply` after a bridge restart, with the ticket reinjected on cold resume. |
| Removal version in the README | (not checked) | `0.153.x` tags still ship the subcommand; 0.154.0 is the first without it | Accept: README fix |

No leg returned a bare GO. Both gave falsifiers. Claude's: an empty trailing `final_answer`, now confirmed by replay. Codex's: a cold-resume `codex-reply` that doesn't return an exact token in `structuredContent.content` within its timeout.

## Actionable recommendations, in order (agreed in round 3)

1. **Must: release threads (repo issue #3).**
   - What the 0.174.0 source shows (`thread_lifecycle.rs`, as Codex read it): after `thread/unsubscribe`, once the last subscriber has gone and the thread has been idle for the configured delay (default 60 s), app-server shuts the thread down along with its MCP runtime, then emits `thread/closed`. `codex exec` sends `thread/unsubscribe` when it shuts down.
   - The change: call it once a turn settles and no `codex-reply` is queued for the thread. On release, invalidate the thread in `knownThreadIds` (`src/turn-runner.ts` `ensureThread`) so the next reply resumes cold.
   - Still to check live: the descendants drain, including the npm wrappers.
2. **Must: handle the `promise.finally` rejection (repo issue #2).** In `src/index.ts` `createLazyTurnRunner`, use `promise.then(clear, clear)`. Test: an `initialize()` that rejects leaves the process alive, and the next call respawns. Codex reproduced the exit on Node 24.22.1.
3. **Must: one selector rule** in `src/turn-runner.ts` `selectFinalText`:
   - take the last `final_answer` with non-whitespace text, returned as-is;
   - otherwise join the unphased messages;
   - commentary-only counts as empty, so the existing empty-completion error fires;
   - keep an explicit partial-answer phase as partial.

   TDD with fake-server scenarios: a real final followed by an empty final; commentary only; unphased legacy.
4. **Must: live cold-resume check.**
   - Start a ticketed thread. Release it, or restart the bridge.
   - `codex-reply` asking for an exact token. Assert the token appears in both `content[0].text` and `structuredContent.content`.
   - Have the reply call a ticketed MCP tool, which proves the reinjected `config.mcp_servers` works after release.
   - Extend `tests/live.smoke.test.ts`: its cross-process case resumes without a ticket and doesn't assert the answer text.
5. **Should: bound `turn/start`.** Start the deadline before sending. Treat stdout `close`/`end` as transport-down in `src/app-server-client.ts`. Handle a late acknowledgement without letting a second turn overlap on the thread.
6. **Should: carry the interrupted turn's `turn.error` into `errorText`.** Keep "interrupted after timeout" for the local timer only. On a failed turn, return any final text already received as partial output, with `isError` still true.
7. **Should: housekeeping.**
   - commit `schema/` regenerated against 0.174.0;
   - in the README, change the removal version to 0.154.0, the tested-against version to 0.174.0 and the test count;
   - in the decision record `~/.claude/docs/decisions/2026-09-14-codex-leg-transport.md`, correct the #16068 line and record #24536's closure.
8. **Watch:** #25619, #45361, #62978 (a final item with no `turn/completed`), #62395 (provider diagnostics lost), #66141.
