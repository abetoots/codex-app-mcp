// live: does a cold thread/resume that names no model, effort or instructions keep the thread's
// own? turn 1 at effort high, turn 2 switched to another model at effort low, then a restart and a
// bare resume for turn 3. the rollout's turn_context records what each turn actually ran with.
// usage: node resume-metadata.mjs <cwd>
import { readFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { AppServerClient } from "../../../../dist/app-server-client.js";

const cwd = process.argv[2];
const log = (...a) => console.log(...a);

async function start() {
  const client = new AppServerClient({ cwd });
  await client.initialize();
  return client;
}
function turn(client, params) {
  return new Promise((resolve, reject) => {
    let text = "";
    const offItem = client.on("item/completed", (p) => {
      if (p.threadId === params.threadId && p.item?.type === "agentMessage") text = p.item.text;
    });
    const offDone = client.on("turn/completed", (p) => {
      if (p.threadId !== params.threadId) return;
      offItem(); offDone();
      resolve({ status: p.turn.status, text });
    });
    client.request("turn/start", params).catch(reject);
  });
}
const closed = (client) => new Promise((r) => { client.onExit(() => r()); client.close(); });

const c1 = await start();
const models = (await c1.request("model/list", {})).data.map((m) => m.model ?? m.id);
log("models", models.join(","));
const { thread } = await c1.request("thread/start", {
  cwd, approvalPolicy: "never", sandbox: "read-only",
  developerInstructions: "End every reply with the single word ZEBRA on its own line.",
});
const threadId = thread.id;
const first = await c1.request("thread/read", { threadId });
const model1 = first.thread.model;
const model2 = models.find((m) => m !== model1);
log("thread", threadId, "model1", model1, "model2", model2);
log("turn1", JSON.stringify(await turn(c1, { threadId, input: [{ type: "text", text: "Reply with: one" }], effort: "high" })));
log("turn2", JSON.stringify(await turn(c1, { threadId, input: [{ type: "text", text: "Reply with: two" }], model: model2, effort: "low" })));
await closed(c1);

const c2 = await start();
await c2.request("thread/resume", { threadId, cwd, approvalPolicy: "never", sandbox: "read-only", excludeTurns: true });
log("after resume, thread/read model", (await c2.request("thread/read", { threadId })).thread.model);
log("turn3", JSON.stringify(await turn(c2, { threadId, input: [{ type: "text", text: "Reply with: three" }] })));
await closed(c2);

const file = execSync(`ls ~/.codex/sessions/*/*/*/*${threadId}.jsonl`).toString().trim();
const contexts = readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.type === "turn_context");
contexts.forEach((e, i) => log(`turn_context ${i + 1}: model=${e.payload.model} effort=${e.payload.effort ?? e.payload.reasoning_effort}`));
