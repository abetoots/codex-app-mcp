# Turn holds, cancellation and request deadlines (2026-12-08)

Decided during the reground fixes (tracking: [#4](https://github.com/abetoots/codex-app-mcp/issues/4)). README.md describes the resulting behaviour. This records why.

**Participants:** the owner decided each item below, in session, on options and a recommendation from Claude (the lead). The gauntlet reviewers raised the findings behind them (Codex, Antigravity, code-reviewer, test-quality-assessor).

## 1. A turn acknowledged after its deadline holds its thread (2026-12-07)

- **Decision:** the timed-out call returns `interrupted` with an empty `turnId`. When the late acknowledgement arrives, the turn is interrupted (unless it had already ended), and later replies on that thread wait until it has ended, app-server answers the interrupt, or app-server exits.
- **Why:** without the hold, a reply could start while the late turn was still running and pick up its output.
- **Alternatives:** release at once and accept the overlap; or fail the thread outright.
- **Trade-off:** a turn/start that app-server never acknowledges, on an app-server that stays up, blocks that thread until app-server exits. Accepted risk.
- **Reversible:** yes; the hold is one map (`pendingStarts` in [src/turn-runner.ts](../../src/turn-runner.ts)).

## 2. An acknowledged turn stopped locally holds its thread the same way (2026-12-08)

- **Decision:** a turn stopped by its deadline or by a cancel holds its thread until app-server reports it ended, answers the turn/interrupt, or exits.
- **Why:** upstream 0.174.0 appears to order an interrupt before the next input, but that was unverified live. The hold makes the order certain.
- **Alternatives:** trust upstream's ordering and start the next reply at once.
- **Trade-off:** a reply right after a timeout waits for the interrupt to land. The hold also ends on the interrupt's reply, which app-server sends once the turn has stopped (read from 0.174.0 source, not checked live), so it can't outlast an app-server that answers that interrupt.
- **Reversible:** yes; it reuses the same hold.

## 3. No deadline for requests other than turn/start (2026-12-08)

- **Decision:** thread/start, thread/resume, thread/read and model/list keep no deadline.
- **Why:** the only way to hit it is an app-server that stays up but stops answering. That case is documented as undetected, and a deadline would mean new mechanism: expiry, an app-server restart, and its tests.
- **Alternatives:** a fixed deadline (e.g. 60 s) that fails the call and restarts app-server.
- **Trade-off:** a silent app-server leaves such calls waiting, and a cancelled call's thread stays loaded meanwhile. Accepted risk.
- **Reversible:** yes; it could be added in `AppServerClient.request`.

## 4. Review scope after round 3 (2026-12-08)

The owner chose a full-roster round 4, then a fresh Codex round 5 after round 4's one blocker. Each round's rulings are checkpoint comments on #4.

## Cancellation contract (follows from the above)

- A cancelled call sends no turn that wasn't already sent.
- A running turn is interrupted, and holds its thread as in item 2.
- A cancelled `codex` call lets go of the thread it started once any turn it stopped has ended: the MCP SDK drops a cancelled call's result, so the caller never gets the id.
- A codex-reply model switch is saved only once app-server accepts the turn that makes it, within the call: a turn accepted only after its call's deadline leaves the binding as it was. That is harmless, as a resume names no model and takes the thread's current model from app-server's reply.
- Known limit, upstream: the MCP SDK ignores a cancel of request id 0. That is unreachable from SDK-based clients, whose `initialize` takes id 0. Tracked on [modelcontextprotocol/typescript-sdk#3043](https://github.com/modelcontextprotocol/typescript-sdk/issues/3043).
