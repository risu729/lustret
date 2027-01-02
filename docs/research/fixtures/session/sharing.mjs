// What two tasks would do to each other with one named profile. The runtime
// forbids this, so the trial drives the browser below the task session.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { containerGuest } from "./container.mjs";
import { container, copies, image } from "./stand-in.mjs";

// Each login starts a family of tokens. A token works once and is replaced. The
// second use of a spent one ends the whole family, as some sites do.
const sessions = new Map();
const families = new Map();
const orders = [];
const newToken = () => randomBytes(8).toString("hex");
const form = `<!doctype html><title>Shop</title><p id="who"></p><button id="buy">Buy</button>
<a id="save" download="report.txt">Save</a><script>
const el = (name) => document.getElementById(name);
fetch("/me").then((reply) => reply.text()).then((user) => {
  el("who").textContent = user;
  document.body.dataset.ready = "loaded";
});
el("buy").addEventListener("click", async () => {
  await fetch("/buy", { method: "POST", body: el("who").textContent });
  document.body.dataset.ready = "bought";
});
el("save").href = URL.createObjectURL(new Blob(["synthetic " + location.search]));</script>`;

const site = createServer(async (request, response) => {
  const url = new URL(request.url, "http://shop.localhost");
  const cookies = Object.fromEntries(
    (request.headers.cookie ?? "").split("; ").map((pair) => pair.split("=")),
  );
  const user = sessions.get(cookies.session) ?? "nobody";
  const set = (name, value, age = 9000) =>
    response.appendHeader("set-cookie", `${name}=${value}; Path=/; HttpOnly; Max-Age=${age}`);
  let body = form;
  if (url.pathname === "/login") {
    const [session, refresh] = [newToken(), newToken()];
    const asked = url.searchParams.get("user");
    sessions.set(
      session,
      ["first", "second"].find((name) => name === asked),
    );
    families.set(refresh, { live: true, current: refresh });
    set("session", session);
    set("refresh", refresh);
    body = "signed in";
  } else if (url.pathname === "/logout") {
    // The server forgets the session, or only the browser does.
    if (url.searchParams.has("server")) sessions.delete(cookies.session);
    set("session", "", 0);
    body = "signed out";
  } else if (url.pathname === "/me") body = user;
  else if (url.pathname === "/refresh") {
    const family = families.get(cookies.refresh);
    if (family && family.current !== cookies.refresh) family.live = false;
    body = family?.live ? "refreshed" : "refused";
    if (family?.live) {
      family.current = newToken();
      families.set(family.current, family);
      set("refresh", family.current);
    }
  } else if (url.pathname === "/buy") {
    const parts = await Array.fromAsync(request);
    orders.push({ shown: Buffer.concat(parts).toString(), charged: user });
    body = "ok";
  } else if (url.pathname === "/tick") body = "ok";
  response.setHeader("content-type", "text/html");
  response.end(body);
}).listen(0, "127.0.0.1");
await new Promise((resolve) => {
  site.once("listening", resolve);
});
const origin = `http://shop.localhost:${site.address().port}`;

let files = [];
const bucket = {
  wanted: () => [],
  record: async (reported) => {
    files = reported;
  },
};
const guest = containerGuest({
  container,
  image,
  connect: async () => {},
  install: async () => {},
  files: bucket,
});
let lease;
async function start(snapshot) {
  lease = new AbortController();
  return guest.start({
    launch: snapshot ? { kind: "restore", snapshot } : { kind: "fresh" },
    lease: lease.signal,
    waitUntil: () => {},
    begin: async () => {},
    changed: () => {},
  });
}
async function save(browser) {
  await browser.close();
  const copy = await guest.snapshot();
  await guest.stop();
  return copy;
}
const never = new AbortController().signal;
let browser = await start();
async function run(tab, script, stop = never) {
  const outcome = await browser.run({ script, tab }, stop);
  assert(!outcome.failed, outcome.text);
  return outcome;
}
const text = ({ text: value }) => value.split("\n")[0];
const reached = (state) => `await page.evaluate(async () => {
  while (document.getElementById("who") && document.body.dataset.ready !== "${state}")
    await new Promise((resolve) => setTimeout(resolve, 20));
});`;
const visit = (path) => `await page.goto("${origin}${path}"); ${reached("loaded")}`;
// Print what happened and fail if a later version behaves differently.
function note(name, value, expected) {
  console.log(name.padEnd(56), value);
  assert.deepEqual(value, expected, name);
}

console.log("One live browser, tasks A and B");
const opened = await run(null, `${visit("/login?user=first")} ${visit("/?a")} return "ready"`);
const [{ id: a }] = opened.tabs;
const both = await run(null, `${visit("/?b")} return "ready"`);
const { id: b } = both.tabs.find(({ id }) => id !== a);

note(
  "B's client lists A's tab",
  both.tabs.some(({ id }) => id === a),
  true,
);
note(
  "B reads A's page by its number",
  text(await run(a, "return page.url()")).endsWith("/?a"),
  true,
);
await run(a, `${visit("/?moved")} return ""`);
note(
  "B opens another page in A's tab, A sees",
  text(await run(a, "return new URL(page.url()).search")),
  "?moved",
);
await run(b, `await page.evaluate(() => localStorage.setItem("draft", "B")); return ""`);
note(
  "B stores a draft, A reads",
  text(await run(a, `return await page.evaluate(() => localStorage.getItem("draft"))`)),
  "B",
);
const from = performance.now();
const click = `await page.click("#who"); await page.waitForTimeout(1000); await page.click("#who")`;
await Promise.all([a, b].map((tab) => run(tab, click)));
note("Two scripts of 1 s click in two tabs at once", performance.now() - from < 1900, true);

const stop = new AbortController();
const ticking = `for (let i = 0; i < 20; i++) { await page.evaluate(() => fetch("/tick")); await page.waitForTimeout(100); } return "ended"`;
let ended = 0;
let left = 0;
const [cut, kept] = await Promise.all([
  run(a, ticking, stop.signal).then((outcome) => {
    left = performance.now();
    return outcome;
  }),
  run(b, ticking).then((outcome) => {
    ended = performance.now();
    return outcome;
  }),
  sleep(500).then(() => stop.abort()),
]);
note("A is cancelled, B's script", [cut.stopped, text(kept)], [true, "ended"]);
note("  A's cancel is answered only after B's script", left > ended - 300, true);

await run(b, `${visit("/login?user=second")} return ""`);
await run(
  a,
  `await page.evaluate(() => document.getElementById("buy").click()); ${reached("bought")}`,
);
note("B switches the account, A buys", orders.at(-1), {
  shown: "first",
  charged: "second",
});
await run(b, `${visit("/logout?server")} return ""`);
note(
  "B signs out, A is",
  text(await run(a, `${visit("/?a")} return await page.textContent("#who")`)),
  "nobody",
);

await run(a, `${visit("/?a")} return ""`);
await run(b, `${visit("/?b")} return ""`);
const download = `await page.evaluate(() => document.getElementById("save").click());
await page.waitForTimeout(1000)`;
await run(a, download);
await run(b, download);
await browser.report();
note(
  "Both save report.txt, files",
  files.map(({ name }) => name),
  ["report.txt"],
);
note("  its content", readFileSync("/files/out/report.txt", "utf8"), "synthetic ?b");

const cleared = await browser.clear("shop.localhost");
note("B clears the site, tabs left", cleared.tabs.length, 0);
const { tabs } = await run(null, `${visit("/login?user=first")} return ""`);
const running = run(tabs.at(-1).id, ticking).then(
  ({ failed }) => (failed ? "failed" : "ended"),
  () => "lost",
);
await sleep(500);
await browser.close();
note("A closes during B's script, B's script is", await running, "lost");
lease.abort();
await guest.stop();

console.log("\nTwo copies of one saved profile");
browser = await start();
await run(null, `${visit("/login?user=first")} return ""`);
const base = await save(browser);
const me = `${visit("/")} return await page.textContent("#who")`;
const refresh = `${visit("/refresh")} return await page.textContent("body")`;
browser = await start(base);
note(
  "A signed in, refreshes",
  [text(await run(null, me)), text(await run(null, refresh))],
  ["first", "refreshed"],
);
await run(null, `${visit("/logout")} return ""`);
const fromA = await save(browser);
browser = await start(base);
note(
  "B signed in, refreshes",
  [text(await run(null, me)), text(await run(null, refresh))],
  ["first", "refused"],
);
await run(
  null,
  `await page.goto("${origin}/"); await page.evaluate(() => localStorage.setItem("draft", "B"))`,
);
const fromB = await save(browser);
browser = await start(fromA);
note(
  "A's copy is kept, B's draft",
  text(
    await run(
      null,
      `${visit("/")} return String(await page.evaluate(() => localStorage.getItem("draft")))`,
    ),
  ),
  "null",
);
note("  A's refresh token is", text(await run(null, refresh)), "refused");
await save(browser);
browser = await start(fromB);
note("B's copy is kept, A had signed out, signed in as", text(await run(null, me)), "first");
await save(browser);
site.close();
assert(copies.length > 0 && !container.running);
console.log("PASS sharing or copying a profile lets two tasks change each other's results");
