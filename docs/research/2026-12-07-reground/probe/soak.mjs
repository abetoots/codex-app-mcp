// live soak (the reground's "Done means"): drives the built bridge, dist/index.js, over MCP stdio
// for 30 minutes of short calls, a new `codex` thread one minute and a `codex-reply` on it the
// next, and samples how many processes run under the bridge. passes when every call answered
// (no error, and the reply carries the token it was asked for),
// the count is back at the baseline after a drain (taken once the warm-up thread had unloaded),
// with no zombies, both halves were sampled (at least once per call), and the second half's median
// count is no higher than the first half's: growth,
// not a brief spike while one slow turn's thread stays loaded.
// exits 1 on FAIL. usage: node soak.mjs <cwd> [minutes]
import { execSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";

// absolute, as it is used twice: as the bridge's own directory and as each call's cwd
const cwd = resolve(process.argv[2]);
const minutes = Number(process.argv[3] ?? 30);
const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0)}s]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function descendants(root) {
  const rows = execSync("ps -eo pid=,ppid=,stat=,comm=").toString().trim().split("\n").map((l) => l.trim().split(/\s+/));
  const found = [];
  const walk = (p) => rows.filter((r) => +r[1] === p).forEach((r) => { found.push(r); walk(+r[0]); });
  walk(root);
  return { n: found.length, zombies: found.filter((r) => r[2].startsWith("Z")).length, names: found.map((r) => r[3]).sort().join(",") };
}

// the built bridge, found from this script's place in the repo, so <cwd> can be any directory
const bridgeEntry = fileURLToPath(new URL("../../../../dist/index.js", import.meta.url));
// the SDK passes the bridge only a short allowlist of environment variables: pass CODEX_BIN too, so
// a run can point at another codex (the fake, for a dry run); unset, it is the real codex on PATH
const env = { ...getDefaultEnvironment(), ...(process.env.CODEX_BIN ? { CODEX_BIN: process.env.CODEX_BIN } : {}) };
const transport = new StdioClientTransport({ command: "node", args: [bridgeEntry], cwd, env, stderr: "ignore" });
const client = new Client({ name: "soak", version: "0.0.0" });
await client.connect(transport);
const bridge = transport.pid;
const sample = (label) => { const d = descendants(bridge); log(label, `${d.n} descendants (${d.zombies} zombie)`, d.names); return d; };

const args = { cwd, sandbox: "read-only", "approval-policy": "never", effort: "low", "timeout-seconds": 120 };
async function call(name, extra) {
  const r = await client.callTool({ name, arguments: { ...args, ...extra } }, undefined, { timeout: 180_000 });
  return { ok: !r.isError, threadId: r.structuredContent?.threadId, text: String(r.content?.[0]?.text ?? "").slice(0, 40) };
}
// a call counts as answered only if it is no error and carries the token it was asked to repeat
const answered = (r, token) => r.ok && r.text.includes(token);

const warm = await call("codex", { prompt: "Reply with exactly: WARM. Do not run any commands." });
log("warm-up", JSON.stringify(warm));
await sleep(90_000);
const baseline = sample("baseline");

let threadId;
let max = baseline.n;
// a failed warm-up fails the run too. limit: a process leaked by the warm-up is part of the
// baseline, so the run can't see it; only growth after it
let failures = answered(warm, "WARM") ? 0 : 1;
const halves = [[], []]; // every sample's count, first half and second half of the run
for (let m = 0; m < minutes; m++) {
  const started = Date.now();
  const r = m % 2 === 0
    ? await call("codex", { prompt: `Reply with exactly: S${m}. Do not run any commands.` })
    : await call("codex-reply", { threadId, prompt: "Repeat your previous reply exactly. Do not run any commands." });
  if (m % 2 === 0) threadId = r.threadId;
  if (!answered(r, `S${m - (m % 2)}`)) failures++;
  log(`call ${m}`, JSON.stringify(r));
  // at least one sample per call, however long the call took
  do {
    const n = sample(`  m${m}`).n;
    max = Math.max(max, n);
    halves[m < minutes / 2 ? 0 : 1].push(n);
    await sleep(15_000);
  } while (Date.now() - started < 60_000);
}
for (let i = 0; i < 10; i++) {
  await sleep(15_000);
  sample("drain");
}
const final = sample("final");
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? 0;
const medians = halves.map(median);
const sampled = halves.every((h) => h.length > 0);
const pass = sampled && final.n === baseline.n && final.zombies === 0 && failures === 0 && medians[1] <= medians[0];
log(`RESULT baseline=${baseline.n} max=${max} medians=${medians.join("/")} final=${final.n} zombies=${final.zombies} failures=${failures}`, pass ? "PASS" : "FAIL");
await client.close();
process.exitCode = pass ? 0 : 1;
