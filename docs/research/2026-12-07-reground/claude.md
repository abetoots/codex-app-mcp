# Claude lead: independent findings, 2026-12-07

Method: `agent-skills:deep-research`, run locally with no workers (none were authorized). One pass plus a gap pass. Everything below was fetched or run on 2026-12-07; nothing comes from memory. Sources: the GitHub REST API (`gh api`), release notes for every stable tag from 0.163.0 to 0.174.0, a local `codex app-server generate-json-schema` from codex-cli 0.174.0, `npm test`, and a scan of the local `~/.codex/sessions` rollouts.

## 1. Tracked upstream issues

| Item | State on 2026-12-07 | What changed since about 2026-10-14 |
|---|---|---|
| #25619 app-server silent `turn/completed` after a compaction failure | open, 5 comments | Nothing; last updated 2026-07-28 |
| #24536 `codex exec` silent empty, MCP tools deferred | **closed not_planned, 2026-11-29** | Maintainer (etraut-openai): "I don't think `codex exec` should infer failure from the absence of a visible answer or tool call." |
| #16068 `model_context_window` breaks auto-compaction | closed as duplicate, **2026-03-28** | Nothing new. It was already closed when the September decision record cited it as live. Correct the record. |
| #45361 per-thread `config` on thread/start hangs (0.154.0) | open, 1 comment | Maintainer, 2026-09-14: could not reproduce on macOS; asked for a repro client, provider and config. No reply since. |
| #42252, #36799, #32973 | open | No activity since August/September |
| PR #42993, removal of `codex mcp-server` | merged 2026-09-05 | Nothing restored. No issue or PR since asks for it or adds a replacement (search: `repo:openai/codex "mcp-server" created:>2026-09-05`). |
| openai/codex-plugin-cc | not archived; last push and release v1.0.6 on 2026-07-08; 550 open issues | Dormant for five months. Wraps the app-server too (its README). Building our own was the right call and still is. |

New issues that matter to us:
- **#57518** (closed not_planned, 2026-10-28). The model can end a turn with a second, **empty** `final_answer` agent message after the real answer. The maintainer calls it expected: "The stream makes no guarantee that the last `agent_message` contains a non-empty final answer." The report concerns `codex exec --json` on 0.164.0, but the rollout items are the same ones app-server streams as `item/completed`. That second part is my inference.
- #61067 (open). app-server answers unknown methods with -32600, not -32601. Only matters if we probe for optional methods; we don't.
- #66141 (open, Python SDK). New requests hang after the app-server's stdout closes while the child stays alive with stdin open. The same class of bug can hit our client (see 3).
- #64518 (open). The shared app-server daemon (`daemon_auto_start`, on by default for the TUI) runs MCP servers and hooks with the first CLI's environment. We spawn `codex app-server --stdio`, which is a standalone transport. `codex app-server --help` (0.174.0) lists `--stdio` as "equivalent to `--listen stdio://`", and the daemon is separate: `codex app-server daemon`, or `--listen unix:// --managed-daemon`. So I infer it doesn't affect us.
- #61750 (open). Subagent spawns carry no message text in the app-server stream. Only matters if we ever show subagent activity.

## 2. app-server, 0.162.1 to 0.174.0

Stable releases since the last schema commit: 0.163.0, 0.164.0, 0.165.0, 0.166.0, 0.167.0 to 0.167.2, 0.168.0, 0.169.0, 0.169.1, 0.170.0, 0.171.0, 0.172.0, 0.173.0, 0.174.0 (2026-12-04). 0.176.0 alphas ship several times a day.

Method set (committed schema at 0.162.1 compared with a fresh 0.174.0 generation):
- Client requests added: `account/securitySetup/read`, `feedback/save`, `modelProvider/list`, `modelProvider/config/write`, `modelProvider/default/set`. None removed.
- Server notifications added: `thread/readState/changed`, `thread/search/partial`, `thread/section/changed`. None removed.
- **The set of server-to-client request methods is unchanged.** One addition: an opt-in initialize capability, `requiredHumanApproval`, which enables a new `humanCommand` kind on command approvals ("Only accept, decline, and cancel are valid"). We don't opt in. If it ever reached us, our `{decision:"decline"}` is still valid.
- `required` is unchanged for every params and response type we use: TurnStartParams, ThreadResumeParams, ThreadStartParams, TurnStartResponse, TurnCompletedNotification, ErrorNotification, ItemCompletedNotification. `Turn`, `TurnError` and `CodexErrorInfo` are unchanged. `ThreadItem` gains `startedAtMs` and `completedAtMs`. There is still no native "final message" field on `Turn`.
- `codex app-server --help` still labels it `[experimental]`.
- Upstream hardening relevant to our own workarounds: #61817 "Isolate app-server turn metadata by turn ID" (0.171.0), #62096 "Centralize app-server turn error conversion" (0.171.0), #60434 "Reset app-server turn summaries when a turn starts" (0.169.0). Our client-side turnId correlation stays; these only make the upstream side saner.

Verification run here: `npm test` (its `pretest` regenerates `schema/` from the installed 0.174.0 and rebuilds) gave **159 passed, 2 skipped**, including the schema-drift check. A live `mcp__codex__codex` hello on 0.174.0 returned "hi", with `threadId` and the content mirror present.

## 3. What needs doing, ranked

No must-fix: nothing I found breaks us on 0.174.0.

**Falsifier.** If our server is broken on 0.174.0, the most likely way is that `selectFinalText` returns an empty trailing `final_answer` (#57518). That turns a real answer into our "completed with no text" error. Evidence it is rare for us: across 2,949 local rollouts that hold a `final_answer`, I found 1 empty final answer (2026-10-14, a `codex_exec` session), and it was the only final answer in its turn, not a trailing duplicate. So it's possible but not observed.

1. **should, small.** `src/turn-runner.ts` `selectFinalText`: return the last **non-empty** `final_answer`, and fall back as now. Add a fake-server scenario that sends a real final answer followed by an empty one. Cheap, and it follows the maintainer's stated contract.
2. **should, housekeeping.** Commit the regenerated `schema/` against 0.174.0. The working tree is now regenerated by `npm test`. README drift: "tested against codex-cli 0.154.0" and "91 tests" are both stale (0.174.0; 159 tests). Correct the decision record's #16068 line, and record that #24536 was closed with the maintainer's rationale.
3. **should, low.** `src/app-server-client.ts` treats the child as down only on `exit` and `error`. Also treat stdout `close`/`end` as down, so pending and new requests reject instead of hanging (the #66141 class). This is defensive: no field report on our side.
4. **skip.** Adopting the new methods or notifications (modelProvider/*, feedback/save, readState, search, sections), `requiredHumanApproval`, or the dynamic-tool `supportedResultFormat`. None serves the `codex` / `codex-reply` surface.
5. **skip, still.** npx/npm distribution (the earlier open offer). Nothing upstream changed that decision.
6. **watch.** #25619 and #45361 stay open with no movement. The empty-completion guard (`isEmptyCompletion`) stays as it is.

## Gaps

- The learn.chatgpt.com app-server docs page came back only as a summary from the scraper. The "still experimental" claim rests on the 0.174.0 CLI help text, not the page.
- I didn't diff individual 0.176.0 alpha schemas.
- #57518's applicability to app-server is my inference from the shared rollout items. It has not been reproduced through app-server.
