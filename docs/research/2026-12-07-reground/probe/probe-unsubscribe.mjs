// probe: does thread/unsubscribe make codex app-server 0.174.0 unload an idle thread and stop
// its mcp children? and does thread/resume inside the idle window keep it alive cleanly?
import { execSync } from "node:child_process";
import { AppServerClient } from "/home/anon/tmp-create-codex-mcp/dist/app-server-client.js";

const cwd = process.argv[2];
const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function descendants(root) {
  const rows = execSync("ps -eo pid=,ppid=,stat=,args=").toString().trim().split("\n").map((l) => {
    const m = l.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/);
    return { pid: +m[1], ppid: +m[2], stat: m[3], args: m[4] };
  });
  const out = [];
  const walk = (p) => rows.filter((r) => r.ppid === p).forEach((r) => { out.push(r); walk(r.pid); });
  walk(root);
  return out;
}
const summary = (pid) => {
  const d = descendants(pid);
  const zombies = d.filter((r) => r.stat.startsWith("Z")).length;
  return `${d.length} descendants (${zombies} zombie)`;
};

const client = new AppServerClient({ cwd });
const pid = client.child.pid;
for (const m of ["thread/closed", "thread/status/changed", "thread/started"]) {
  client.on(m, (p) => log("notify", m, JSON.stringify(p).slice(0, 200)));
}
client.onServerRequest((m) => { log("server request", m); return undefined; });
await client.initialize();
log("app-server pid", pid, summary(pid));

const start = () => client.request("thread/start", { cwd, approvalPolicy: "never", sandbox: "read-only" })
  .then((r) => r.thread.id);

// phase a: start, unsubscribe, watch for unload
const a = await start();
log("A started", a);
for (let i = 0; i < 3; i++) { await sleep(5000); log("A idle", summary(pid)); }
log("A unsubscribe ->", JSON.stringify(await client.request("thread/unsubscribe", { threadId: a })));
for (let i = 0; i < 9; i++) { await sleep(10000); log("A after unsub", summary(pid)); }
log("A second unsubscribe ->", JSON.stringify(await client.request("thread/unsubscribe", { threadId: a }).catch((e) => e.message)));

// phase b: start, unsubscribe, resume at 30 s (inside the window), then check it stays loaded
const base = summary(pid);
const b = await start();
await sleep(10000);
log("B started", b, summary(pid), "baseline before B:", base);
log("B unsubscribe ->", JSON.stringify(await client.request("thread/unsubscribe", { threadId: b })));
await sleep(30000);
log("B resume at 30s ->", JSON.stringify(await client.request("thread/resume", { threadId: b, cwd, approvalPolicy: "never", sandbox: "read-only" })
  .then((r) => ({ id: r.thread?.id, status: r.thread?.status })).catch((e) => `ERR ${e.message}`)));
for (let i = 0; i < 5; i++) { await sleep(15000); log("B after resume", summary(pid)); }
log("B unsubscribe again ->", JSON.stringify(await client.request("thread/unsubscribe", { threadId: b })));
for (let i = 0; i < 8; i++) { await sleep(10000); log("B after 2nd unsub", summary(pid)); }
log("B resume after unload ->", JSON.stringify(await client.request("thread/resume", { threadId: b, cwd, approvalPolicy: "never", sandbox: "read-only" })
  .then((r) => ({ id: r.thread?.id })).catch((e) => `ERR ${e.message}`)));
client.close();
