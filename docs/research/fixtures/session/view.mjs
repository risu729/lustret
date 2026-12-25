// Act in the tabs of a real browser as the owner's page will, through the task
// session and the supervisor's view.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { ownerBrowsers } from "./browsers.mjs";
import { containerGuest } from "./container.mjs";
import { session } from "./session.mjs";
import { container, copies, image, until } from "./stand-in.mjs";
import { nodeStorage } from "./test-storage.mjs";

const page = (body) => `<!doctype html><meta charset="utf-8"><body style="margin:0">${body}`;
// Goes into an attribute, so it has no double quotes.
const send = "(text) => fetch('/seen', { method: 'POST', body: text })";
const seen = [];
const pages = new Map();
const shop = (port) =>
  page(`<title>Shop</title><h1 style="height:40px;margin:0">Shop</h1>
<iframe src="http://pay.localhost:${port}/pay" style="width:400px;height:100px;border:0"></iframe>
<p><button id="ask" style="width:100px;height:40px" onclick="(${send})(String(confirm('Sure?')))">Ask</button>
<a target="_blank" href="/more" style="position:absolute;left:200px;top:160px;height:40px">More</a>
<div id="box" style="width:100px;height:100px;background:red"></div>
<script>setInterval(() => {
  if (document.title === "Moving") document.getElementById("box").style.marginLeft = (Date.now() / 5) % 400 + "px";
}, 16);</script>`);
pages.set(
  "/pay",
  page(`<form onsubmit="(${send})(card.value); return false">
<input id="card" style="width:200px;height:30px"><button style="width:80px;height:30px">Pay</button></form>`),
);
// A list of a frame that is scrolled, a date and a word to select.
const report = `onchange="(${send})(this.id + '=' + this.value)"`;
pages.set(
  "/fields",
  page(`<title>Fields</title><div style="height:900px"></div>
<select id="size" ${report} style="display:block;width:200px;height:30px">
<option>One<optgroup label="More"><option disabled>Two<option>Three</optgroup></select>
<input type="date" id="day" ${report} style="display:block;width:200px;height:30px">
<input id="word" value="hello world" style="display:block;width:200px;height:30px"
onselect="(${send})(this.value.slice(this.selectionStart, this.selectionEnd))">
<div style="height:900px"></div><script>scrollTo(0, 850)</script>`),
);
pages.set(
  "/phone",
  page(`<title>Phone</title><meta name="viewport" content="width=device-width">
<button style="width:100px;height:40px" onclick="(${send})(innerWidth + 'x' + innerHeight)">Go</button>`),
);
pages.set("/more", page("<title>More</title><h1>More</h1>"));
const site = createServer(async (request, response) => {
  if (request.method === "POST")
    seen.push(Buffer.concat(await Array.fromAsync(request)).toString());
  response.setHeader("content-type", "text/html");
  response.end(pages.get(request.url.split("?")[0]));
}).listen(0, "127.0.0.1");
await new Promise((resolve) => {
  site.once("listening", resolve);
});
const { port } = site.address();
pages.set("/", shop(port));
pages.set(
  "/around",
  page(`<title>Around</title><iframe src="http://pay.localhost:${port}/fields"
style="position:absolute;left:20px;top:30px;width:400px;height:300px;border:10px solid"></iframe>`),
);
const origin = `http://shop.localhost:${port}`;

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
task.open({
  owner: "fixture",
  task: "one",
  authorization: "current",
  profile: "shared",
});
async function execute(script, tab) {
  const { next } = await task.call("status", {});
  const reply = await task.call("execute", { operation: next, script, ...(tab ? { tab } : {}) });
  assert.equal(reply.operation?.failed, false, reply.result?.text ?? reply.refused);
  const { operation, result, tabs } = reply;
  return { text: result.text.split("\n")[0], tab: tabs[0].tab, person: operation.personNeeded };
}

async function connect() {
  const start = performance.now();
  const state = { frames: 0, bytes: 0, acknowledge: true, closed: null };
  const { hear, left } = task.connect({
    send(text) {
      const message = JSON.parse(text);
      Object.assign(state, message);
      if (!message.frame) return;
      state.first ??= Math.round(performance.now() - start);
      state.frames += 1;
      state.bytes += text.length;
      if (state.acknowledge) hear('{"ack":true}');
    },
    close: (reason) => {
      state.closed = reason;
    },
  });
  hear('{"start":true}');
  await until(() => state.list);
  return {
    state,
    left,
    ask: (message) => hear(JSON.stringify(message)),
    click(x, y) {
      hear(JSON.stringify({ mouse: { type: "down", x, y } }));
      hear(JSON.stringify({ mouse: { type: "up", x, y } }));
    },
  };
}
async function giveBack({ ask, state }) {
  ask({ return: true });
  await until(() => state.closed);
  let status;
  const refresh = async () => {
    status = await task.call("status", {});
  };
  await until(() => {
    refresh();
    return status?.next;
  });
  assert.equal(status.operation.phase, "completed");
}

const { tab, person } = await execute(
  `await page.goto("${origin}/"); await handoff("Pay, please"); return "never"`,
);
assert.equal(person, true);
let owner = await connect();
console.log("Tabs", owner.state.list.tabs);
const { id } = owner.state.list.tabs.find(({ title }) => title === "Shop");
owner.ask({ tab: id });
await until(() => owner.state.frame);
const { width, height, data } = owner.state.frame;
assert.deepEqual([...Buffer.from(data, "base64").subarray(0, 3)], [0xff, 0xd8, 0xff]);
console.log("First frame after", owner.state.first, "ms, page of", width, "x", height);

// The input and the button are in a frame of another site.
owner.click(50, 55);
await sleep(200);
owner.ask({ text: "42" });
owner.ask({ compose: "やま" });
owner.ask({ text: "山x" });
owner.ask({ key: { name: "Backspace" } });
owner.ask({ key: { name: "Enter" } });
await until(() => seen.length === 1);
owner.click(240, 55);
await until(() => seen.length === 2);
assert.deepEqual(seen, ["42山", "42山"]);
console.log("Text, composition, keys and clicks reached the frame of another site");

owner.click(50, 170);
await until(() => owner.state.dialog?.type);
assert.deepEqual(owner.state.dialog, { type: "confirm", message: "Sure?", default: "" });
owner.ask({ dialog: { accept: true } });
await until(() => seen.length === 3);
assert.equal(seen[2], "true");
await until(() => owner.state.dialog.type === "");
console.log("A dialog was shown and accepted");

// Chrome draws lists and pickers outside its frames. The page with the fields
// starts at x and y.
async function fields(where, script, x, y) {
  await giveBack(owner);
  await execute(`${script}; await handoff("Choose, please")`, tab);
  owner = await connect();
  owner.ask({ tab: id });
  await until(() => owner.state.frame);
  await sleep(1000);
  seen.length = 0;
  owner.click(x + 50, y + 65);
  await until(() => owner.state.field?.type === "select");
  assert.deepEqual(
    owner.state.field.options.map(({ text, group, off }) => [text, group, off]),
    [
      ["One", "", false],
      ["Two", "More", true],
      ["Three", "More", false],
    ],
  );
  const choose = (pick) => owner.ask({ pick: { ...pick, turn: owner.state.field.turn } });
  choose({ value: "2" });
  await until(() => owner.state.field.type === "" && seen.length === 1);
  assert.equal(seen[0], "size=Three");
  owner.click(x + 15, y + 95);
  await until(() => owner.state.field.type === "date");
  choose({});
  await until(() => owner.state.field.type === "");
  for (const name of "12252026") owner.ask({ key: { name } });
  await until(() => seen.includes("day=2026-12-25"));
  owner.click(x + 190, y + 95);
  await until(() => owner.state.field.type === "date");
  choose({ value: "2027-01-02" });
  await until(() => seen.includes("day=2027-01-02"));
  for (const count of [1, 2])
    for (const type of ["down", "up"]) owner.ask({ mouse: { type, x: x + 20, y: y + 125, count } });
  await until(() => seen.includes("hello"));
  owner.ask({ key: { name: "a", ctrl: true } });
  await until(() => seen.includes("hello world"));
  console.log("A list, a date, a double click and Ctrl+A worked in", where);
}
await fields("a scrolled page", `await page.goto("${origin}/fields")`, 0, 0);
await fields("a scrolled frame of another site", `await page.goto("${origin}/around")`, 30, 40);
await giveBack(owner);

// What the description of execute tells an agent to do for a phone's page.
const shape = `return await page.evaluate(() => [screen.width, screen.height,
  navigator.maxTouchPoints, navigator.userAgentData.mobile, /Headless/.test(navigator.userAgent),
  navigator.languages, Intl.DateTimeFormat().resolvedOptions().timeZone].join())`;
const languages = "en-US,en,ja-JP,ja,Asia/Tokyo";
const desktop = await execute(`await page.goto("${origin}/phone"); ${shape}`, tab);
assert.equal(desktop.text, `1920,1080,0,false,false,${languages}`);
await execute(
  `await browse.emulate({ viewport: { width: 412, height: 915, deviceScaleFactor: 2.625, mobile: true }, touch: true,
   userAgent: "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36" });
   await page.reload(); await handoff("Look, please")`,
  tab,
);
owner = await connect();
owner.ask({ tab: id });
await until(() => owner.state.frame?.width === 412 && owner.state.frame.height === 915);
seen.length = 0;
await sleep(500);
owner.click(50, 20);
await until(() => seen.length === 1);
assert.equal(seen[0], "412x915");
await giveBack(owner);
assert.equal((await execute(shape, tab)).text, `412,915,5,true,false,${languages}`);
await execute(
  `await browse.emulate({ viewport: "reset", touch: false, userAgent: "reset" }); await page.reload()`,
  tab,
);
assert.equal((await execute(shape, tab)).text, desktop.text);
console.log("A page took the shape of a phone, also for the owner, and lost it again");

await execute(`await page.goto("${origin}/"); await handoff("Go on, please")`, tab);
owner = await connect();
owner.ask({ tab: id });
await until(() => owner.state.frame);
await sleep(500);

owner.click(215, 170);
await until(() => owner.state.list.tabs.some(({ title }) => title === "More"));
const other = owner.state.list.tabs.find(({ title }) => title === "More").id;
let before = owner.state.frames;
owner.ask({ tab: other });
await until(() => owner.state.list.tab === other && owner.state.frames > before);
console.log("The site's new tab was shown");
owner.ask({ tab: id });
await until(() => owner.state.list.tab === id);
// A phone loses its connection and comes back to the same page.
owner.left();
owner = await connect();
owner.ask({ tab: id });
await until(() => owner.state.frame);
await giveBack(owner);
console.log("The owner left, came back and gave the browser back");

// A page without a site, beside other empty tabs. The owner's page finds it by
// its title.
const blank = await execute(
  `await page.evaluate(() => { document.title = "Written"; }); await handoff("Look, please")`,
);
owner = await connect();
await until(() => owner.state.list.tabs.some(({ title }) => title === "Written"));
assert.equal(owner.state.address, null);
assert.equal(owner.state.title, "Written");
assert(owner.state.list.tabs.filter((one) => one.origin === "about:").length > 1);
await giveBack(owner);
assert.equal(blank.person, true);
console.log("The tab in which the agent asked was known by its title");

// The agent goes on in the same page, and a moving page keeps its limit.
await execute(
  `await page.evaluate(() => { document.title = "Moving"; }); await handoff("Look, please")`,
  tab,
);
owner = await connect();
owner.ask({ tab: id });
await until(() => owner.state.frame);
[before, owner.state.bytes] = [owner.state.frames, 0];
await sleep(3000);
const frames = owner.state.frames - before;
console.log(
  "Moving page:",
  frames / 3,
  "frames and",
  Math.round(owner.state.bytes / 3072),
  "KiB per second",
);
assert(frames > 9 && frames <= 31);
// The page of the owner stops taking frames.
owner.state.acknowledge = false;
await sleep(300);
before = owner.state.frames;
await sleep(500);
assert.equal(owner.state.frames, before);
await giveBack(owner);

const back = await execute(
  `await page.evaluate(() => { document.title = "Shop"; }); return await page.title()`,
  tab,
);
assert.equal(back.text, "Shop");
at += 10 * 60_000;
await task.alarm();
await until(() => !container.running);
assert.equal(copies.length, 1);
console.log("The agent went on and the idle stop saved the profile");

// The owner comes back after the browser has stopped for lack of use.
await execute(`await page.goto("${origin}/?key=1"); await handoff("Come back, please")`);
at += 10 * 60_000;
await task.alarm();
await until(() => !container.running);
owner = await connect();
assert(!owner.state.list.tabs.some(({ title }) => title === "Shop"));
assert.equal(owner.state.address, `${origin}/`);
// Its tab is gone with the earlier browser.
assert.equal(owner.state.title, null);
owner.ask({ open: true });
await until(() => owner.state.list.tabs.some(({ title }) => title === "Shop"));
await giveBack(owner);
console.log("Opening the link started the browser again, with its page");
assert.deepEqual(await task.call("close_session", {}), { closed: true });
site.close();
console.log("PASS");
