// A private test driver. Only runs inside the throwaway sandbox of run.sh.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cpSync, existsSync, readdirSync, readFileSync, readlinkSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { startBrowser } from "./browser-run.mjs";
import { runScript } from "./script.mjs";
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
const requests = [];
const site = createServer((request, response) => {
  requests.push(request.url);
  response.setHeader("Content-Type", "text/html");
  response.end({ "/": page, "/done": receipt }[request.url] ?? "");
}).listen(0, "127.0.0.1");
await new Promise((resolve) => {
  site.once("listening", resolve);
});
const origin = `http://127.0.0.1:${site.address().port}`;

// Stand in for Container exec. The role check needs the real UID, so this
// starts the two programs directly. The environment is the one it would set.
const children = new Set();
const container = {
  async exec(argv, { signal }) {
    const role = argv.at(-1);
    assert(argv.at(-2) === "/opt/lustret/role" && ["supervisor", "browse"].includes(role));
    const child =
      role === "supervisor"
        ? spawn("/opt/lustret/supervisor", { env: {}, stdio: ["pipe", "pipe", "ignore"] })
        : spawn("/opt/lustret/browse", ["mcp", "--tools", "execute"], {
            env: {
              HOME: relay,
              OPENCODE_BROWSER_HOME: relay,
              OPENCODE_BROWSER_STORE_ID: id,
              OPENCODE_BROWSER_AUTO_UPDATE: "off",
              OPENCODE_BROWSER_AUTOSTART: "0",
              OPENCODE_BROWSER_HUMAN_INPUT: "off",
            },
            stdio: ["pipe", "pipe", "ignore"],
          });
    children.add(child);
    signal.addEventListener("abort", () => child.kill("SIGTERM"), { once: true });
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
const relayStatus = async (token) => {
  const response = await fetch("http://127.0.0.1:19988/tools/call", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "tabs", arguments: { action: "list" } }),
  });
  await response.text();
  return response.status;
};
const contains = (directory, value) =>
  readdirSync(directory, { recursive: true, withFileTypes: true }).some(
    (entry) => entry.isFile() && readFileSync(`${entry.parentPath}/${entry.name}`).includes(value),
  );

let copies = 0;
let firstToken;
const guest = {
  async start({ launch, lease, waitUntil }) {
    rmSync(profile, { recursive: true, force: true });
    if (launch.kind === "restore")
      cpSync(launch.snapshot, profile, { recursive: true, verbatimSymlinks: true });
    const browser = await startBrowser({ container, lease, waitUntil });
    return {
      ...browser,
      run: (input, stop) => runScript({ container, lease, input, stop }),
    };
  },
  async snapshot() {
    // The clean close ended every process and deleted the relay's state. Chrome's
    // empty zygote processes can take some more milliseconds.
    await until(() => others().length === 0, performance.now() + 500);
    assert(!existsSync(relay) && !contains(profile, firstToken));
    copies += 1;
    const target = `/work/copy-${copies}`;
    cpSync(profile, target, { recursive: true, verbatimSymlinks: true });
    return target;
  },
  async stop() {
    // Like a Container stop, this ends every process and drops the disk.
    for (const pid of others()) process.kill(pid, "SIGKILL");
    await until(() => children.size === 0 && others().length === 0);
    rmSync(relay, { recursive: true, force: true });
  },
};

let at = Date.now();
let alarm = null;
const task = session({
  storage: nodeStorage(new DatabaseSync("/work/task.sqlite")),
  guest,
  slots: { take: async () => true, release: async () => {} },
  setAlarm: (time) => {
    alarm = time;
  },
  waitUntil: (work) => work,
  clock: () => at,
});
let { next } = task.open({ owner: "fixture", task: "one", authorization: "current" });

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
assert.equal(await relayStatus(firstToken), 200);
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
assert.equal(await relayStatus(relayToken()), 200);
assert.equal(await relayStatus(firstToken), 401);

// Losing the relay in a script must not look like an ended operation.
const lost = next;
const cut = execute(`await page.waitForTimeout(20_000)`, restored.tabs[0].tab);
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
console.log("PASS one task ran, was cancelled, saved and restored");
