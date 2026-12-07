// live: three short threads through the built TurnRunner, then a reply inside the idle window;
// counts the app-server's descendants until they return to baseline.
import { execSync } from "node:child_process";
import { AppServerClient } from "/home/anon/tmp-create-codex-mcp/dist/app-server-client.js";
import { TurnRunner } from "/home/anon/tmp-create-codex-mcp/dist/turn-runner.js";

const cwd = process.argv[2];
const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function count(root) {
  const rows = execSync("ps -eo pid=,ppid=,stat=").toString().trim().split("\n").map((l) => l.trim().split(/\s+/));
  let n = 0, z = 0;
  const walk = (p) => rows.filter((r) => +r[1] === p).forEach((r) => { n++; if (r[2].startsWith("Z")) z++; walk(+r[0]); });
  walk(root);
  return `${n} descendants (${z} zombie)`;
}
const client = new AppServerClient({ cwd });
client.on("thread/closed", (p) => log("thread/closed", p.threadId));
await client.initialize();
const pid = client.child.pid;
const runner = new TurnRunner(client);
log("baseline", count(pid));
const settings = { cwd, approvalPolicy: "never", sandbox: "read-only" };
const ids = [];
for (const word of ["ONE", "TWO", "THREE"]) {
  const { threadId } = await runner.startThread(settings);
  ids.push(threadId);
  const r = await runner.runTurn(threadId, `Reply with exactly the word ${word} and nothing else. Do not run any commands.`, { effort: "low" });
  log(word, r.status, JSON.stringify(r.text), count(pid));
}
await sleep(20000);
log("reply on thread ONE ~20 s after its neighbours finished", count(pid));
await runner.ensureThread(ids[0], settings);
const r = await runner.runTurn(ids[0], "What word did you reply with before? Reply with that word only.", { effort: "low" });
log("reply", r.status, JSON.stringify(r.text), count(pid));
for (let i = 0; i < 10; i++) { await sleep(10000); log("drain", count(pid)); }
client.close();
