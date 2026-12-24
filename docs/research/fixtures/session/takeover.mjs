// Could the owner act in the tab of a running task through Chrome's own
// screencast? The runtime has nothing like this. The trial opens a debugging port
// that the image never has, and plays the owner's side with it.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { ownerBrowsers } from "./browsers.mjs";
import { containerGuest } from "./container.mjs";
import { session } from "./session.mjs";
import { container, image, until } from "./stand-in.mjs";
import { nodeStorage } from "./test-storage.mjs";

const form = `<!doctype html><meta charset="utf-8"><title>Order</title>
<input id="name"><input id="code"><button id="send">Send</button>
<a id="more" target="_blank" href="/?more">More</a>
<select id="list"><option>one<option>two</select>
<div id="box" style="width:200px;height:100px;background:red"></div><script>
const seen = document.body.dataset;
seen.memory = Math.random();
document.addEventListener("compositionstart", () => { seen.composed = "yes"; });
document.addEventListener("touchstart", () => { seen.touched = "yes"; });
document.getElementById("send").addEventListener("click", async (event) => {
  if (!event.isTrusted) return;
  const values = ["name", "code"].map((id) => document.getElementById(id).value);
  await fetch("/send", { method: "POST", body: values.join() });
  seen.sent = "yes";
});
setInterval(() => {
  if (seen.moves) document.getElementById("box").style.marginLeft = (Date.now() / 5) % 400 + "px";
}, 16);</script>`;
const orders = [];
const site = createServer(async (request, response) => {
  if (request.method === "POST")
    orders.push(Buffer.concat(await Array.fromAsync(request)).toString());
  response.setHeader("content-type", "text/html");
  response.end(form);
}).listen(0, "127.0.0.1");
await new Promise((resolve) => {
  site.once("listening", resolve);
});
const origin = `http://shop.localhost:${site.address().port}`;

let at = Date.now();
const shared = ownerBrowsers(nodeStorage(new DatabaseSync("/work/owner.sqlite")), () => at);
const task = session({
  storage: nodeStorage(new DatabaseSync("/work/task.sqlite")),
  guest: containerGuest({ container, image, prepare: async () => {}, record: async () => {} }),
  files: { list: () => [] },
  browsers: {
    take: async (...args) => shared.take(...args),
    release: async (...args) => shared.release(...args),
  },
  setAlarm: () => {},
  waitUntil: (work) => work,
  clock: () => at,
});
let { next } = task.open({
  owner: "fixture",
  task: "one",
  authorization: "current",
  profile: "shared",
});
async function execute(script, tab) {
  const reply = await task.call("execute", { operation: next, script, ...(tab ? { tab } : {}) });
  assert.equal(reply.operation?.failed, false, reply.result?.text ?? reply.refused);
  next = reply.next;
  const [{ tab: first }] = reply.tabs;
  return { text: reply.result.text.split("\n")[0], tab: first, tabs: reply.tabs.length };
}

async function connect() {
  const list = await fetch("http://127.0.0.1:9333/json/list");
  const { webSocketDebuggerUrl } = (await list.json()).find(({ url }) => url.startsWith(origin));
  const socket = new WebSocket(webSocketDebuggerUrl);
  await new Promise((resolve) => {
    socket.addEventListener("open", resolve);
  });
  const waiting = new Map();
  const frames = [];
  let last = 0;
  function send(method, params = {}) {
    last += 1;
    const reply = Promise.withResolvers();
    waiting.set(last, reply);
    socket.send(JSON.stringify({ id: last, method, params }));
    return reply.promise;
  }
  socket.addEventListener("message", ({ data }) => {
    const { id, result, method, params } = JSON.parse(data);
    if (waiting.has(id)) {
      waiting.get(id).resolve(result);
      waiting.delete(id);
    }
    if (method !== "Page.screencastFrame") return;
    frames.push({ at: performance.now(), bytes: Buffer.from(params.data, "base64").length });
    send("Page.screencastFrameAck", { sessionId: params.sessionId });
  });
  const read = async (expression) => {
    const { result } = await send("Runtime.evaluate", { expression, returnByValue: true });
    return result.value;
  };
  const centre = async (id) => {
    const box = `document.getElementById("${id}").getBoundingClientRect()`;
    return { x: await read(`${box}.x + 10`), y: await read(`${box}.y + 10`) };
  };
  return {
    socket,
    frames,
    send,
    read,
    async click(id) {
      const mouse = { ...(await centre(id)), button: "left", clickCount: 1 };
      await send("Input.dispatchMouseEvent", { type: "mousePressed", ...mouse });
      await send("Input.dispatchMouseEvent", { type: "mouseReleased", ...mouse });
    },
    async tap(id) {
      await send("Emulation.setTouchEmulationEnabled", { enabled: true });
      const touchPoints = [await centre(id)];
      await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints });
      await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    },
  };
}
const cast = { format: "jpeg", quality: 60 };

// The processor time of all Chrome processes in ticks of 10 ms.
function ticks() {
  let sum = 0;
  for (const pid of readdirSync("/proc").filter((name) => /^\d+$/u.test(name))) {
    try {
      if (!readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("/opt/google/chrome")) continue;
      const fields = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ");
      sum += Number(fields[11]) + Number(fields[12]);
    } catch (error) {
      // The process ended after the listing.
      assert(["ENOENT", "ESRCH"].includes(error.code));
    }
  }
  return sum;
}
async function load(owner, name) {
  const [from, seen, start] = [ticks(), owner.frames.length, performance.now()];
  await sleep(3000);
  const seconds = (performance.now() - start) / 1000;
  const frames = owner.frames.slice(seen);
  const bytes = frames.reduce((sum, frame) => sum + frame.bytes, 0);
  console.log(name, {
    framesPerSecond: Math.round(frames.length / seconds),
    kibPerSecond: Math.round(bytes / 1024 / seconds),
    cpuPercent: Math.round((ticks() - from) / seconds),
  });
}

const filled = await execute(`await page.goto("${origin}/"); await page.fill("#code", "42");
  await page.evaluate(() => document.getElementById("name").addEventListener("input", ({ target }) => {
    document.body.dataset.typed = target.value;
  }));
  return await page.evaluate(() => document.body.dataset.memory)`);
const { tab, text: memory } = filled;

let owner = await connect();
const from = performance.now();
await owner.send("Page.startScreencast", cast);
await until(() => owner.frames.length > 0);
const [{ at: shown, bytes }] = owner.frames;
console.log("First frame", { ms: Math.round(shown - from), bytes });
await sleep(500);
await load(owner, "Still page, watched");
await owner.read(`document.body.dataset.moves = "yes"`);
await load(owner, "Moving page, watched");
await owner.send("Page.stopScreencast");
await load(owner, "Moving page, not watched");
await owner.read("delete document.body.dataset.moves");
await owner.send("Page.startScreencast", cast);

// Japanese text as an input method sends it.
const name = `document.getElementById("name").value`;
await owner.click("name");
await owner.send("Input.imeSetComposition", {
  text: "やまだ",
  selectionStart: 3,
  selectionEnd: 3,
});
assert.equal(await owner.read(name), "やまだ");
await owner.send("Input.insertText", { text: "山田" });
assert.equal(await owner.read(name), "山田");
assert.equal(await owner.read("document.body.dataset.composed"), "yes");
console.log("Composed Japanese text arrived");

// An open list of a select element is a separate window of the system.
await sleep(300);
const before = owner.frames.length;
await owner.click("list");
await sleep(500);
console.log("Frames after opening a list", owner.frames.length - before);
const press = { type: "keyDown", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 };
await owner.send("Input.dispatchKeyEvent", press);
const enter = { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 };
await owner.send("Input.dispatchKeyEvent", enter);
assert.equal(await owner.read(`document.getElementById("list").value`), "two");

// Nothing in the browser holds the agent back.
const during = await execute(`return await page.inputValue("#name")`, tab);
assert.equal(during.text, "山田");
console.log("The agent's script also ran during the takeover");

// The agent cancels a script while the owner looks at the page.
const running = task.call("execute", {
  operation: next,
  script: `for (let i = 0; i < 400; i++) {
    await page.evaluate((n) => { document.body.dataset.tick = n; }, i);
    await page.waitForTimeout(100); }`,
  tab,
});
let moved = false;
const watch = setInterval(async () => {
  moved = Number(await owner.read("document.body.dataset.tick")) > 3;
}, 100);
await until(() => moved);
clearInterval(watch);
const cancelled = await task.call("cancel", { operation: next });
assert.equal(cancelled.operation.phase, "unknown");
assert.equal((await running).result, null);
const repeated = await task.call("execute", { operation: next, script: "return 1", tab });
assert.notEqual(repeated.operation?.phase, "completed");
console.log("Repeating the cancelled operation", repeated.refused ?? repeated.operation);
({ next } = cancelled);
const stopped = await owner.read("document.body.dataset.tick");
await sleep(500);
assert.equal(await owner.read("document.body.dataset.tick"), stopped);
assert.equal(await owner.read(name), "山田");
console.log("A cancelled script ended. The owner stayed connected to the same page");

owner.socket.close();
owner = await connect();
assert.equal(await owner.read("document.body.dataset.memory"), memory);
await owner.tap("send");
await until(() => orders.length > 0);
assert.equal(await owner.read("document.body.dataset.touched"), "yes");
const seen = owner.frames.length;
await owner.click("more");
await sleep(1000);
console.log("Frames of a tab that the site opened", owner.frames.length - seen);
owner.socket.close();
console.log("The owner disconnected, came back to the same page and sent the form");

const back = await execute(
  `return await page.evaluate(() =>
    ["memory", "sent", "typed"].map((name) => document.body.dataset[name]).join())`,
  tab,
);
// Its earlier script also collected what the owner typed.
assert.equal(back.text, `${memory},yes,山田`);
assert.equal(back.tabs, 2);
assert.deepEqual(orders, ["山田,42"]);
console.log("The agent went on in the same page. One order was sent");

// The idle clock only knows scripts.
owner = await connect();
let ended = false;
owner.socket.addEventListener("close", () => {
  ended = true;
});
at += 3 * 60_000;
await task.alarm();
await until(() => ended && !container.running);
assert.deepEqual(await task.call("execute", { operation: next, script: "1", tab }), {
  refused: "no_tab",
});
assert.deepEqual(await task.call("close_session", {}), { closed: true });
assert.equal(orders.length, 1);
console.log("The idle stop ended the owner's connection. The old tab handle is refused");
site.close();
console.log("PASS");
