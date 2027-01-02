// A private test driver. Only runs inside the throwaway sandbox of run.sh.
import assert from "node:assert/strict";
import { cpSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { ownerBrowsers } from "./browsers.ts";
import { containerGuest } from "./container.ts";
import { migrate } from "./migrations.ts";
import { openTabs } from "./script.ts";
import { session } from "./session.ts";
import { accepts, container, copies, image, others, quiet, relay, until } from "./stand-in.mjs";
import { taskTables } from "./task-tables.ts";
import { nodeStorage } from "./test-storage.ts";

const minute = 60_000;
const page = `<!doctype html><title>Local project</title>
<label for="project">Project</label><input id="project"><button id="check">Check</button>
<p id="result">Pending</p><a id="next" href="/done" hidden>Receipt</a><script>
const el = (name) => document.getElementById(name);
el("check").addEventListener("click", (event) => {
  if (!event.isTrusted || el("project").value !== "Moss 42") return;
  localStorage.setItem("marker", "Moss 42");
  el("result").textContent = "Verified";
  el("next").hidden = false;
});</script>`;
const receipt = `<!doctype html><title>Receipt</title><h1></h1><script>
document.querySelector("h1").textContent = localStorage.getItem("marker") ?? "Missing";</script>`;
const seed = `<!doctype html><title>Seeding</title><p>Synthetic</p><script>
document.cookie = "seed=1; Max-Age=9000";
localStorage.setItem("seed", "1");
sessionStorage.setItem("seed", "1");
addEventListener("beforeunload", (event) => event.preventDefault());
addEventListener("pagehide", () => localStorage.setItem("late", "1"));
const opening = indexedDB.open("seed", 1);
opening.addEventListener("success", async () => {
  await navigator.serviceWorker.register("/worker.js");
  await navigator.serviceWorker.ready;
  document.title = "Seeded";
});</script>`;
const requests = [];
const site = createServer((request, response) => {
  requests.push(request.url);
  response.setHeader(
    "Content-Type",
    request.url === "/worker.js" ? "text/javascript" : "text/html",
  );
  response.end({ "/": page, "/done": receipt, "/seed": seed }[request.url] ?? "");
}).listen(0, "127.0.0.1");
await new Promise((resolve) => {
  site.once("listening", resolve);
});
const origin = `http://127.0.0.1:${site.address().port}`;

let at = Date.now();
let alarm = null;
let next;
const shared = ownerBrowsers(nodeStorage(new DatabaseSync("/work/owner.sqlite")), () => at);
shared.create("shared", "Shared");
function open(name) {
  let files = [];
  const kept = {
    wanted: () => [],
    record: async (reported) => {
      files = reported;
    },
  };
  const opened = session({
    task: name,
    storage: migrate(nodeStorage(new DatabaseSync(`/work/${name}.sqlite`)), taskTables),
    guest: containerGuest({ container, image, prepare: async () => {}, files: kept }),
    files: { list: () => files },
    browsers: {
      take: async (...args) => shared.take(...args),
      release: async (...args) => shared.release(...args),
    },
    setAlarm: (time) => {
      alarm = time;
    },
    waitUntil: (work) => work,
    clock: () => at,
  });
  ({ next } = opened.open("shared"));
  return opened;
}
let task = open("one");

async function execute(script, tab) {
  const from = performance.now();
  const reply = await task.call("execute", { operation: next, script, ...(tab ? { tab } : {}) });
  console.log(
    JSON.stringify({
      ms: Math.round(performance.now() - from),
      operation: reply.operation?.phase ?? reply.refused,
      failed: reply.operation?.failed,
      text: reply.result?.text,
      images: reply.result?.screenshots.map(({ data }) => data.length),
      tabs: reply.tabs?.map(({ title }) => title),
    }),
  );
  next = reply.next ?? next;
  return reply;
}

const first = await execute(`await page.goto("${origin}/");
  await page.fill("#project", "Moss 42"); await page.click("#check");
  return await page.textContent("#result")`);
assert.match(first.result.text, /^Verified/u);
cpSync(relay, "/work/first-relay", { recursive: true });
assert(accepts("/work/first-relay"));
const [{ tab }] = first.tabs;
const link = await execute(`await page.click("#next"); return await page.textContent("h1")`, tab);
assert.match(link.result.text, /^Moss 42/u);
const shot = await execute("return await page.screenshot()", tab);
assert.equal(shot.result.screenshots[0].mimeType, "image/png");
// The page must behave as in front, also behind another tab.
const front = `return await page.evaluate(() => new Promise((resolve) => {
  requestAnimationFrame(() => resolve([document.visibilityState, document.hasFocus()].join()));
}))`;
assert.match((await execute(front, tab)).result.text, /^visible,true/u);
const thrown = await execute(`throw new Error("synthetic")`, tab);
assert.deepEqual([thrown.operation.failed, thrown.tabs.length], [true, 1]);

let last = next;
let running = execute(
  `for (let i = 0; i < 400; i++) { await page.evaluate((n) => fetch("/tick/" + n), i);
   await page.waitForTimeout(100) }`,
  tab,
);
await sleep(1500);
const busy = async () => {
  const tabs = await openTabs({ container, lease: new AbortController().signal });
  return tabs.map(({ busy: used }) => used);
};
assert.deepEqual(await busy(), [true]);
const from = performance.now();
let cancelled = await task.call("cancel", { operation: last });
console.log(JSON.stringify({ cancelMs: Math.round(performance.now() - from) }));
assert.equal(cancelled.operation.phase, "unknown");
assert.equal((await running).result, null);
assert.deepEqual(await busy(), [false]);
let ticks = requests.length;
await sleep(1000);
assert(ticks > 5 && requests.length === ticks, "The script went on after the cancel");
next = cancelled.next;
assert.equal((await execute("return 1 + 1", tab)).operation.phase, "completed");

// A script may use more tabs and close the one it started in.
const more = await execute(`const other = await context.newPage(); await context.newPage();
  await other.goto("${origin}/"); await network.start(); return "done"`);
assert.match(more.result.text, /^done/u);
assert.deepEqual(await busy(), [false, true, false, false]);
last = next;
running = execute(`const other = await context.newPage(); await other.goto("${origin}/");
  await page.close(); await network.start({ page: other });
  for (let i = 0; i < 400; i++) { await other.evaluate((n) => fetch("/tick/" + n), i);
    await other.waitForTimeout(100) }`);
await sleep(2500);
assert.equal((await busy()).filter(Boolean).length, 2);
cancelled = await task.call("cancel", { operation: last });
assert.equal(cancelled.operation.phase, "unknown");
assert.equal((await running).result, null);
assert(!(await busy()).includes(true));
const earlier = ticks;
ticks = requests.length;
await sleep(1000);
assert(ticks > earlier + 5 && requests.length === ticks, "The script went on in another tab");
({ next } = cancelled);

at += 3 * minute;
await task.alarm();
await until(() => copies.length === 1 && quiet());
assert.deepEqual(await task.call("execute", { operation: next, script: "1", tab }), {
  refused: "no_tab",
});
const restored = await execute(
  `await page.goto("${origin}/done"); return await page.textContent("h1")`,
);
assert.match(restored.result.text, /^Moss 42/u);
assert(accepts(relay) && !accepts("/work/first-relay"));

// Closing saves the named profile for another task.
assert.deepEqual(await task.call("close_session", {}), { closed: true });
assert(copies.length === 2 && !container.running);
task = open("two");
const second = await execute(
  `await page.goto("${origin}/done"); return await page.textContent("h1")`,
);
assert.match(second.result.text, /^Moss 42/u);

// Delete one site with a host under it. Its page writes again while it closes.
const { port } = site.address();
const [shop, other] = ["app.example", "other"].map(
  (name) => `http://${name}.localhost:${port}/seed`,
);
const read = `return await page.evaluate(async () => [document.cookie, localStorage.length,
  sessionStorage.length, (await indexedDB.databases()).length,
  (await navigator.serviceWorker.getRegistrations()).length].join("|"))`;
const visit = async (url) => {
  const { result, tabs } = await execute(`await page.goto("${url}");
    await page.waitForFunction(() => document.title === "Seeded"); await page.click("p"); ${read}`);
  assert.match(result.text, /^seed=1\|1\|1\|1\|1/u);
  return tabs;
};
await visit(shop);
const open3 = await visit(other);
assert.equal(open3.length, 3);
const behind = await execute(`await page.click("h1"); ${front}`, open3[0].tab);
assert.match(behind.result.text, /^visible,true/u);
const clear = (args) => task.call("clear_site_data", { operation: next, ...args });
const { confirm } = await clear({ site: "app.example.localhost" });
assert.equal(confirm, "example.localhost");
const before = performance.now();
const cleared = await clear({ site: confirm, confirm });
console.log(JSON.stringify({ clearMs: Math.round(performance.now() - before), ...cleared }));
assert.equal(cleared.operation.failed, false);
({ next } = cleared);
const { tabs: left } = await task.call("status", {});
assert.deepEqual(
  left.map(({ tab: handle }) => handle),
  [open3[0].tab, open3[2].tab],
);
const kept = await execute(read, open3[2].tab);
assert.match(kept.result.text, /^seed=1\|1\|1\|1\|1/u);
const emptied = await execute(`await page.goto("${shop.replace("seed", "blank")}"); ${read}`);
assert.match(emptied.result.text, /^\|0\|0\|0\|0/u);

// Losing the relay in a script must not look like an ended operation.
const lost = next;
const cut = execute(`await page.waitForTimeout(20_000)`, second.tabs[0].tab);
await sleep(1000);
const serve = others().filter((pid) =>
  readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("browse\0serve"),
);
assert.equal(serve.length, 1);
process.kill(serve[0], "SIGKILL");
assert.equal((await cut).refused, "no_task");
assert.deepEqual(await task.call("status", { operation: lost }), { refused: "no_task" });
assert.deepEqual(await task.call("close_session", {}), { closed: true });
assert(quiet() && others().length === 0 && alarm !== null);
site.close();
assert.deepEqual(shared.take("three", "shared"), { snapshot: null });
console.log("PASS two tasks ran, were cancelled, saved, restored and cleared one site");
