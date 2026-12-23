// A private test driver. Only runs inside the throwaway sandbox of run.sh.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, readdirSync, readFileSync, readlinkSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { ownerBrowsers } from "./browsers.mjs";
import { containerGuest } from "./container.mjs";
import { session } from "./session.mjs";
import { nodeStorage } from "./test-storage.mjs";

assert(process.getuid() !== 0 && process.cwd() === "/work");
assert.notEqual(readlinkSync("/proc/self/ns/net"), process.env.TRIAL_PARENT_NETWORK);

const profile = "/home/guest/profile";
const relay = "/tmp/lustret-browse";
const minute = 60_000;
const id = readFileSync("/opt/lustret/extension.id", "utf8").trim();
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

const browseEnvironment = (state) => ({
  HOME: state,
  OPENCODE_BROWSER_HOME: state,
  OPENCODE_BROWSER_STORE_ID: id,
  OPENCODE_BROWSER_AUTO_UPDATE: "off",
  OPENCODE_BROWSER_AUTOSTART: "0",
  OPENCODE_BROWSER_HUMAN_INPUT: "off",
});

// Stand in for the Container. Its disk is the profile directory only. The role
// check needs the real UID, so exec starts the two programs directly. The
// environment is the one that the role would set.
const children = new Set();
const image = `synthetic@sha256:${"0".repeat(64)}`;
let copies = 0;
let firstToken;
let exited;
const container = {
  running: false,
  start({ image: named, containerSnapshot }) {
    assert(!container.running && (named === image) !== Boolean(containerSnapshot));
    container.running = true;
    exited = Promise.withResolvers();
    rmSync(profile, { recursive: true, force: true });
    if (containerSnapshot)
      cpSync(containerSnapshot.id, profile, { recursive: true, verbatimSymlinks: true });
  },
  monitor: () => exited.promise,
  async snapshotContainer() {
    // The clean close ended every process and deleted the relay's state. Chrome's
    // empty zygote processes can take some more milliseconds.
    await until(() => others().length === 0, performance.now() + 500);
    assert(!existsSync(relay) && !contains(profile, firstToken));
    copies += 1;
    const copy = `/work/copy-${copies}`;
    cpSync(profile, copy, { recursive: true, verbatimSymlinks: true });
    return { id: copy };
  },
  async destroy() {
    for (const pid of others()) {
      try {
        process.kill(pid, "SIGKILL");
      } catch (error) {
        // It ended by itself after the listing.
        assert.equal(error.code, "ESRCH");
      }
    }
    await until(() => children.size === 0 && others().length === 0);
    rmSync(relay, { recursive: true, force: true });
    container.running = false;
    exited.resolve();
  },
  async exec(argv, { signal }) {
    const role = argv.at(-1);
    assert(argv.at(-2) === "/opt/lustret/role" && ["supervisor", "browse"].includes(role));
    const child =
      role === "supervisor"
        ? spawn("/opt/lustret/supervisor", { env: {}, stdio: ["pipe", "pipe", "ignore"] })
        : spawn("/opt/lustret/browse", ["mcp", "--tools", "execute"], {
            env: browseEnvironment(relay),
            stdio: ["pipe", "pipe", "ignore"],
          });
    children.add(child);
    signal.addEventListener("abort", () => child.kill("SIGKILL"), { once: true });
    const { promise, resolve } = Promise.withResolvers();
    child.once("close", (code) => {
      children.delete(child);
      resolve(code);
    });
    return {
      exitCode: promise,
      stdin: Writable.toWeb(child.stdin),
      stdout: Readable.toWeb(child.stdout),
    };
  },
};

async function until(ready, end = performance.now() + 10_000) {
  if (ready()) return;
  assert(performance.now() < end, "Nothing changed for too long");
  await sleep(20);
  await until(ready, end);
}

// Every process of the sandbox except its first one and this driver.
const others = () =>
  readdirSync("/proc")
    .filter((name) => /^\d+$/u.test(name))
    .map(Number)
    .filter((pid) => pid !== 1 && pid !== process.pid);

const relayToken = () => readFileSync(`${relay}/relay-token`, "utf8").trim();
// Whether the running relay serves a client that has this copy of its state.
const accepts = (state) =>
  spawnSync("/opt/lustret/browse", ["tabs", "list"], { env: browseEnvironment(state) }).status ===
  0;
const contains = (directory, value) =>
  readdirSync(directory, { recursive: true, withFileTypes: true }).some(
    (entry) => entry.isFile() && readFileSync(`${entry.parentPath}/${entry.name}`).includes(value),
  );

let at = Date.now();
let alarm = null;
let next;
const shared = ownerBrowsers(nodeStorage(new DatabaseSync("/work/owner.sqlite")), () => at);
function open(name) {
  const opened = session({
    storage: nodeStorage(new DatabaseSync(`/work/${name}.sqlite`)),
    guest: containerGuest({ container, image, prepare: async () => {} }),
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
  const scope = { owner: "fixture", task: name, authorization: "current", profile: "shared" };
  ({ next } = opened.open(scope));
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
firstToken = relayToken();
cpSync(relay, "/work/first-relay", { recursive: true });
assert(accepts("/work/first-relay"));
const [{ tab }] = first.tabs;
const link = await execute(`await page.click("#next"); return await page.textContent("h1")`, tab);
assert.match(link.result.text, /^Moss 42/u);
const shot = await execute("return await page.screenshot()", tab);
assert.equal(shot.result.screenshots[0].mimeType, "image/png");
const thrown = await execute(`throw new Error("synthetic")`, tab);
assert.deepEqual([thrown.operation.failed, thrown.tabs.length], [true, 1]);

const last = next;
const running = execute(
  `for (let i = 0; i < 400; i++) { await page.evaluate((n) => fetch("/tick/" + n), i);
   await page.waitForTimeout(100) }`,
  tab,
);
await sleep(1500);
const from = performance.now();
const cancelled = await task.call("cancel", { operation: last });
console.log(JSON.stringify({ cancelMs: Math.round(performance.now() - from) }));
assert.equal(cancelled.operation.phase, "unknown");
assert.equal((await running).result, null);
const ticks = requests.length;
await sleep(1000);
assert(ticks > 5 && requests.length === ticks, "The script went on after the cancel");
next = cancelled.next;
assert.equal((await execute("return 1 + 1", tab)).operation.phase, "completed");

at += 3 * minute;
await task.alarm();
await until(() => copies === 1 && children.size === 0);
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
assert(copies === 2 && !container.running);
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
assert(children.size === 0 && others().length === 0 && alarm !== null);
site.close();
assert.deepEqual(shared.take("three", "shared"), { snapshot: null });
console.log("PASS two tasks ran, were cancelled, saved, restored and cleared one site");
