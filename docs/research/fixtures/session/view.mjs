// Act in the tabs of a real browser through the supervisor's view, as the
// owner's page will. The session has no such operation yet, so the trial takes
// the browser from the guest that it starts.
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
pages.set("/more", page("<title>More</title><h1>More</h1>"));
const site = createServer(async (request, response) => {
  if (request.method === "POST")
    seen.push(Buffer.concat(await Array.fromAsync(request)).toString());
  response.setHeader("content-type", "text/html");
  response.end(pages.get(request.url));
}).listen(0, "127.0.0.1");
await new Promise((resolve) => {
  site.once("listening", resolve);
});
const { port } = site.address();
pages.set("/", shop(port));
const origin = `http://shop.localhost:${port}`;

let at = Date.now();
const real = containerGuest({ container, image, prepare: async () => {}, record: async () => {} });
let browser;
const guest = {
  ...real,
  async start(options) {
    browser = await real.start(options);
    return browser;
  },
};
const shared = ownerBrowsers(nodeStorage(new DatabaseSync("/work/owner.sqlite")), () => at);
const task = session({
  storage: nodeStorage(new DatabaseSync("/work/task.sqlite")),
  guest,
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
  return { text: reply.result.text.split("\n")[0], tab: reply.tabs[0].tab, tabs: reply.tabs };
}

async function connect() {
  const start = performance.now();
  const view = await browser.view();
  const input = view.stdin.getWriter();
  const state = { frames: 0, bytes: 0, acknowledge: true };
  const ask = (wish) => input.write(new TextEncoder().encode(`${JSON.stringify(wish)}\n`));
  async function read() {
    const decoder = new TextDecoder();
    let rest = "";
    for await (const chunk of view.stdout) {
      const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
      rest = lines.pop();
      for (const line of lines) {
        const message = JSON.parse(line);
        Object.assign(state, message);
        if (!message.frame) continue;
        state.first ??= Math.round(performance.now() - start);
        state.frames += 1;
        state.bytes += line.length;
        if (state.acknowledge) ask({ ack: true });
      }
    }
  }
  read().catch(() => {});
  await until(() => state.list);
  return {
    state,
    ask,
    end: view.end,
    async click(x, y) {
      await ask({ mouse: { type: "down", x, y } });
      await ask({ mouse: { type: "up", x, y } });
    },
  };
}

const { tab } = await execute(`await page.goto("${origin}/"); return "ready"`);
let owner = await connect();
console.log("Tabs", owner.state.list.tabs);
const { id } = owner.state.list.tabs.find(({ title }) => title === "Shop");
await owner.ask({ tab: id });
await until(() => owner.state.frame);
const { width, height, data } = owner.state.frame;
assert.deepEqual([...Buffer.from(data, "base64").subarray(0, 3)], [0xff, 0xd8, 0xff]);
console.log("First frame after", owner.state.first, "ms, page of", width, "x", height);

// The input and the button are in a frame of another site.
await owner.click(50, 55);
await sleep(200);
await owner.ask({ text: "42" });
await owner.ask({ compose: "やま" });
await owner.ask({ text: "山x" });
await owner.ask({ key: { name: "Backspace" } });
await owner.ask({ key: { name: "Enter" } });
await until(() => seen.length === 1);
await owner.click(240, 55);
await until(() => seen.length === 2);
assert.deepEqual(seen, ["42山", "42山"]);
console.log("Text, composition, keys and clicks reached the frame of another site");

await owner.click(50, 170);
await until(() => owner.state.dialog?.type);
assert.deepEqual(owner.state.dialog, { type: "confirm", message: "Sure?", default: "" });
await owner.ask({ dialog: { accept: true } });
await until(() => seen.length === 3);
assert.equal(seen[2], "true");
await until(() => owner.state.dialog.type === "");
console.log("A dialog was shown and accepted");

await owner.click(215, 170);
await until(() => owner.state.list.tabs.some(({ title }) => title === "More"));
const other = owner.state.list.tabs.find(({ title }) => title === "More").id;
let before = owner.state.frames;
await owner.ask({ tab: other });
await until(() => owner.state.list.tab === other && owner.state.frames > before);
console.log("The site's new tab was shown");
await owner.ask({ tab: id });
await until(() => owner.state.list.tab === id);
await owner.end();
console.log("Ended");

// The agent goes on in the same page, and a moving page keeps its limit.
await execute(`await page.evaluate(() => { document.title = "Moving"; }); return "moving"`, tab);
owner = await connect();
await owner.ask({ tab: id });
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
await owner.end();

const back = await execute(
  `await page.evaluate(() => { document.title = "Shop"; }); return await page.title()`,
  tab,
);
assert.equal(back.text, "Shop");
at += 3 * 60_000;
await task.alarm();
await until(() => !container.running);
assert.equal(copies.length, 1);
console.log("The agent went on and the idle stop saved the profile");
site.close();
console.log("PASS");
