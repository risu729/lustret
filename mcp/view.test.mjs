import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createMemoryHistory, RouterContextProvider, RouterProvider } from "@tanstack/react-router";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { createServer } from "vite";

// Node cannot read JSX by itself.
let vite;
let app;
let stage;
before(async () => {
  vite = await createServer({
    root: import.meta.dirname,
    configFile: false,
    appType: "custom",
    logLevel: "error",
    server: { middlewareMode: true, ws: false },
    optimizeDeps: { noDiscovery: true },
  });
  app = await vite.ssrLoadModule("/page/app.tsx");
  stage = await vite.ssrLoadModule("/page/stage.tsx");
});
after(() => vite.close());

const own = {
  task: "1",
  profile: "shop-0123-456",
  state: "idle",
  running: true,
  since: Date.now(),
};
const statistics = {
  start: Date.now(),
  days: [36e5],
  uses: [["shop-0123-456", 36e5]],
  tasks: 1,
  scripts: 0,
  scriptTime: 0,
  asked: 0,
  taken: 0,
  owner: 0,
};
const liveWith = (tasks, known = {}) => {
  const profiles = [{ id: "shop-0123-456", name: "My shop", lastUsed: 0, keptUntil: null }];
  const all = { browsers: 5, profiles, tasks };
  const now = { all, statistics, connected: true, losses: 0, returns: 0, ...known };
  return { get: () => now, subscribe: () => () => {} };
};
async function open(path, live) {
  const router = app.app(live, createMemoryHistory({ initialEntries: [path] }));
  await router.load();
  return router;
}
const page = async (path, live) =>
  renderToString(createElement(RouterProvider, { router: await open(path, live) }));
// The names of what can be pressed, with a mark for what cannot be pressed now.
const controls = (html) =>
  [...html.matchAll(/<(button|a)\b([^>]*)>(.*?)<\/\1>/gsu)].map(
    ([, , attributes, inner]) =>
      (/aria-label="([^"]*)"/u.exec(attributes)?.[1] ??
        Array.from(`>${inner}<`.matchAll(/>([^<>]+)</gu), ([, text]) => text).join("")) +
      (/\sdisabled=/u.test(attributes) ? " (off)" : ""),
  );

test("the first page has a button for each thing that the owner can do", async () => {
  const left = { ...own, task: "7", profile: null, state: "away", until: Date.now() };
  const html = await page("/", liveWith([own, left]));
  assert.deepEqual(controls(html), [
    "Stop the browser: Unnamed 7",
    "Take over: Unnamed 7",
    "Stop the browser: My shop shop-012",
    "Watch: My shop shop-012",
  ]);
  assert.match(html, /href="\/task\/7"/u);
  assert.match(html, /href="\/profile\/shop-0123-456"/u);
  for (const text of ["2 of 5 browsers running", "1.0 h", "Average script time"])
    assert(html.replaceAll("<!-- -->", "").includes(text), text);
  const busy = await page("/", liveWith([{ ...own, state: "working" }]));
  assert.deepEqual(controls(busy), [
    "Stop the browser: My shop shop-012 (off)",
    "Watch: My shop shop-012",
  ]);
  // The first list is there before anything can be sent or the statistics have come.
  const early = await page("/", liveWith([own], { connected: false, statistics: null }));
  assert.deepEqual(controls(early), [
    "Stop the browser: My shop shop-012 (off)",
    "Watch: My shop shop-012",
  ]);
  assert(!early.includes(">0 h<"));
  assert.match(await page("/", liveWith([], { losses: 1 })), /Reconnecting/u);
  const none = { browsers: 5, profiles: [], tasks: [] };
  assert.match(await page("/", liveWith([], { all: none })), /No profiles yet/u);
  assert.match(await page("/profile/shop-0123-456", liveWith([])), /Connecting/u);
});

test("the panel has what the owner can do in each state", async () => {
  const live = liveWith([{ ...own, task: "2", state: "asking" }]);
  const router = await open("/", live);
  const view = {
    task: "1",
    owner: "shop",
    message: "<b>Solve it</b>",
    since: null,
    warned: null,
    lost: null,
    signIns: [],
    screen: true,
  };
  const panel = (shown, more = {}) => {
    const props = { live, view: { ...view, ...more }, shown, acts: {} };
    const child = createElement(stage.PanelOver, props);
    return renderToString(createElement(RouterContextProvider, { router }, child));
  };
  const all = "Profiles, 1 needs you";
  const asked = { status: "AI needs you", who: "you", start: "main", ready: true };
  const html = panel(asked);
  assert.deepEqual(controls(html), ["Move", all, "Take over"]);
  // What the AI wrote is only ever text, and the page says who wrote it.
  assert.match(html, /&lt;b&gt;Solve it.*Written by the AI/su);
  assert.deepEqual(controls(panel({ ...asked, ready: false })).at(-1), "Take over (off)");
  const acting = { status: "You are in control", who: "you", active: true, finish: true };
  const lost = { lost: "https://shop.example/a?b", warned: "The AI can read text." };
  assert.deepEqual(controls(panel(acting, lost)), [
    "Move",
    "&lt;b&gt;Solve it&lt;/b&gt;",
    all,
    "Give back",
    "Open shop.example",
  ]);
  assert.match(panel(acting, { message: "" }), /You are in control/u);
  const signIns = ["a.example: sign-in failed (timeout)", "b.example: sign-in stopped"];
  assert.match(
    panel({ status: "Waiting for AI", who: "ai" }, { message: "", signIns }),
    /aria-label="Sign-in".*a\.example: sign-in failed \(timeout\).*b\.example/su,
  );
  const waits = { status: "Waiting for AI", who: "ai", stops: "The browser stops at 09:05." };
  assert.match(panel(waits, { message: "" }), /The browser stops at 09:05\./u);
  const given = { status: "Given back", who: "ai", note: "Soon.", stop: true, start: "plain" };
  assert.deepEqual(controls(panel({ ...given, ready: true }, { message: "" })), [
    "Move",
    all,
    "Take over",
    "Stop now",
  ]);
});
