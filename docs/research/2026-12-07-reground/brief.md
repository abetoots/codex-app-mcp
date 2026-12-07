# Reground brief, 2026-12-07

You are one leg of a two-model panel (Claude lead and you). Work independently. **Do not make any changes to any files.** Your sandbox is read-only.

Do not call the `claude` tool (the Claude delegate). Answer with your own model only.

## Context (read these, don't trust this summary)

- Repo: `/home/anon/tmp-create-codex-mcp`, a thin stdio MCP server (`codex` / `codex-reply` tools) over `codex app-server`. It replaces the removed `codex mcp-server`. v0.4.0. Code: `src/`, tests: `tests/`, README: `README.md`.
- History and the upstream issues we tracked: `/home/anon/.claude/docs/decisions/2026-09-14-codex-leg-transport.md` (see "Upstream research" and "Correction and real fix").
- The protocol we coded against: `src/protocol.ts`, the generated schema in `schema/` (last committed against codex-cli 0.162.1, commit c20065e on 2026-10-14). Installed now: **codex-cli 0.174.0**. The working tree has an uncommitted schema regeneration (`git diff --stat schema/`, `git status`); that diff is evidence of what changed. Read it, don't commit it.

## Questions

1. **Upstream issue updates since about 2026-10-14.** For each issue, give its current state: open or closed, fixed in which version or PR, any maintainer reply, and anything new that affects us. The issues are openai/codex #25619, #24536, #16068, #45361, #42252, #36799, #32973 and PR #42993 (the removal of `codex mcp-server`). Also look for:
   - new issues about app-server turns completing empty, hanging, or missing errors;
   - any sign that OpenAI restored or replaced an MCP server mode (`codex mcp-server` or similar);
   - the current state of `openai/codex-plugin-cc`.
2. **How `codex app-server` has changed from 0.162.1 to 0.174.0 (and anything newer released).** Cover new, renamed or removed methods and notifications; breaking changes to the params or responses we use (initialize, thread/start, thread/resume, turn/start, turn/interrupt, model/list, thread/read, item/completed, turn/completed, error, server-to-client approval requests); whether it is still marked experimental; and new features we might want (for example a native way to get the final message, or MCP-related capabilities).
3. **What needs doing in this repo**, ranked. Name each item as must-fix (breaks or will break us), should (real value), or skip (not worth it), with the evidence.

## How to work

- Invoke your own `deep-research` skill (`agent-skills:deep-research` if that is how it is named for you) and follow its procedure. If you don't have it, say so plainly and name what you used instead. Primary sources first: the GitHub API or pages for openai/codex issues, releases and changelogs, the app-server docs (https://learn.chatgpt.com/docs/app-server and the repo's `codex-rs/app-server` README), and the local `codex app-server generate-json-schema` output.
- Budget: about 25 lookups. Partial results are fine. Say what you didn't get to.
- State plainly what you actually ran or fetched versus what you answered from memory. Mark any currency claim you did not verify as **unverified**.
- **Verdict protocol:** a bare "looks fine / nothing to do" is not an answer. For question 3, give concrete blockers with severity, or an explicit falsifier: the single most likely thing that, if true, means our server is broken on 0.174.0.

## Output

Reply with your full answer as markdown, with a source URL or local command for every claim. The lead saves it to `docs/research/2026-12-07-reground/codex.md`.
