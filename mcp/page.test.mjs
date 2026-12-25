import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { facts, hours, list, rows } from "./page/list.js";
import { page as task } from "./page/page.js";
import { lasted } from "./page/tasks.js";

const html = await readFile(new URL("page/page.html", import.meta.url), "utf8");

function element(hidden = false) {
  const listeners = {};
  const classes = new Set();
  return {
    hidden,
    textContent: "",
    children: [],
    style: {},
    classList: { toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)) },
    has: (name) => classes.has(name),
    append(...children) {
      this.children.push(...children);
    },
    prepend(child) {
      this.children.unshift(child);
      child.remove = () => this.children.splice(this.children.indexOf(child), 1);
    },
    replaceChildren(...children) {
      this.children = children;
    },
    contains(other) {
      return other === this;
    },
    setPointerCapture() {},
    getBoundingClientRect() {
      return { x: this.x, y: this.y, left: 0, width: this.width, height: this.height };
    },
    addEventListener: (name, listener) => {
      listeners[name] = listener;
    },
    send: (name, event = {}) => listeners[name]({ preventDefault() {}, ...event }),
    click: () => listeners.click({ detail: 0 }),
  };
}

const pixels = (text) => Number(text.replace("px", ""));
const pointer = ([clientX, clientY]) => ({ clientX, clientY, pointerId: 1, target: null });

// One of the owner's pages with synthetic elements, connections and time.
function open(show, pathname, { width = 1280, height = 720, stored = {} } = {}) {
  const elements = new Map();
  for (const [tag, id] of html.matchAll(/<[^>]*\bid="(\w+)"[^>]*>/gu))
    elements.set(id, element(/\shidden\b/u.test(tag)));
  const at = (id) => elements.get(id);
  const panel = Object.assign(at("panel"), { width: 300, height: 46 });
  const sockets = [];
  class WebSocket {
    static OPEN = 1;
    readyState = 1;
    sent = [];
    #listeners = {};
    constructor(url) {
      this.url = url;
      sockets.push(this);
    }
    addEventListener(name, listener) {
      this.#listeners[name] = listener;
    }
    send(text) {
      this.sent.push(text);
    }
    say(state) {
      this.#listeners.message({ data: state === "pong" ? state : JSON.stringify(state) });
    }
    close(reason = "") {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.#listeners.close({ reason });
    }
  }
  const page = { reloads: 0, address: pathname, later: [], intervals: [], sockets, at, stored };
  const listeners = {};
  const storage = {
    getItem: (key) => stored[key] ?? null,
    setItem: (key, value) => {
      stored[key] = value;
    },
    removeItem: (key) => {
      delete stored[key];
    },
  };
  const location = {
    origin: "https://lustret.example",
    pathname,
    reload: () => (page.reloads += 1),
  };
  page.window = {
    WebSocket,
    location,
    innerWidth: width,
    innerHeight: height,
    document: { getElementById: at, createElement: () => element() },
    history: { replaceState: (_state, _title, address) => (page.address = address) },
    localStorage: storage,
    sessionStorage: storage,
    ResizeObserver: class {
      constructor(resized) {
        page.resized = resized;
      }
      observe() {}
    },
    addEventListener: (name, listener) => {
      listeners[name] = listener;
    },
    setTimeout: (work) => page.later.push(work),
    setInterval: (work, time) => page.intervals.push([work, time]),
    clearInterval() {},
  };
  show(page.window);
  const lists = () => sockets.filter(({ url }) => url.endsWith("example/live"));
  const tasks = () => sockets.filter(({ url }) => url.includes("/task/"));
  return Object.assign(page, {
    lists,
    tasks,
    // Where the panel is now, measured from the left and the top.
    place() {
      const { left, right, top, bottom } = panel.style;
      panel.x =
        left === "auto" ? page.window.innerWidth - pixels(right) - panel.width : pixels(left);
      panel.y =
        top === "auto" ? page.window.innerHeight - pixels(bottom) - panel.height : pixels(top);
      return [panel.x, panel.y];
    },
    // The frames of the screen, from the back to the front.
    frames: () => at("desk").children.map(({ src }) => src),
    // Time passes until the screen behind has its first picture, or without one.
    paint({ after = 0, painted = true } = {}) {
      const { now } = Date;
      const line = { classList: { contains: () => painted } };
      for (const frame of at("desk").children)
        frame.contentDocument = { getElementById: () => line };
      Date.now = () => now() + after;
      try {
        page.intervals.findLast(([, time]) => time === 100)[0]();
      } finally {
        Date.now = now;
      }
    },
    status: () => at(at("panel").hidden ? "title" : "status").textContent,
    shown: (...ids) => ids.filter((id) => !at(id).hidden),
    list: (...all) => lists().at(-1).say({ browsers: 5, profiles: [], tasks: all }),
    say: (state) => tasks().at(-1).say(state),
  });
}
const openTask = (options) => open((window) => task(window, "task", "1"), "/task/1", options);
const openProfile = (options) =>
  open((window) => task(window, "profile", "shop"), "/profile/shop", options);

const idle = {
  profile: "shop",
  browser: "running",
  working: false,
  since: 0,
  request: null,
  startable: true,
  control: null,
  screen: 1,
  note: null,
};
const request = { message: "Solve it" };
const hands = { ready: true, typed: false, sent: false, lost: null, hand: "h1" };
const acting = { ...idle, startable: false, control: "you", hands };
const working = { ...idle, working: true, startable: false };

test("the owner watches a script and takes over between two of them", () => {
  const page = openTask();
  page.say(working);
  assert.deepEqual(page.frames(), ["/task/1/look/"]);
  assert.equal(page.at("desk").children[0].allow, "fullscreen");
  assert.equal(page.status(), "Script running");
  assert.deepEqual([page.at("start").hidden, page.at("start").disabled], [false, true]);
  assert.deepEqual(page.shown("cover", "border", "more", "finish", "warning"), ["cover"]);
  // A click on the screen says why nothing happens, until something changes.
  page.at("cover").click();
  assert.match(page.at("note").textContent, /when the script ends/u);
  page.say(idle);
  assert.deepEqual([page.status(), page.at("more").hidden], ["Waiting for AI", true]);
  assert.equal(page.at("start").disabled, false);
  page.say({ ...idle, request });
  assert.deepEqual([page.status(), page.at("message").textContent], ["AI needs you", "Solve it"]);
  assert.deepEqual(page.shown("source", "noted", "stop"), ["source"]);
  page.at("start").click();
  assert.deepEqual(page.tasks()[0].sent, ['{"start":true}']);
  page.say({ ...acting, hands: { ...hands, ready: false } });
  assert.equal(page.status(), "Getting ready");
  assert.deepEqual(page.frames(), ["/task/1/look/"]);
  // The screen to act on loads behind the other one.
  page.say({ ...acting, request });
  assert.deepEqual(page.frames(), ["/task/1/act/h1/", "/task/1/look/"]);
  assert.match(page.at("desk").children[0].allow, /clipboard-read/u);
  page.paint({ painted: false });
  assert.deepEqual([page.status(), page.at("desk").inert], ["Getting ready", true]);
  page.paint();
  assert.deepEqual(page.frames(), ["/task/1/act/h1/"]);
  assert.equal(page.at("desk").inert, false);
  // Only the request and the button are left while the owner acts.
  const ids = ["cover", "border", "about", "task", "start", "finish", "more", "warning"];
  assert.deepEqual(page.shown(...ids), ["border", "task", "finish"]);
  assert.equal(page.at("asked").textContent, "Solve it");
  page.at("task").click();
  assert.equal(page.at("task").ariaExpanded, "true");
});

test("the owner gives the browser back and can stop it at once", () => {
  const page = openTask();
  page.say({ ...acting, hands: { ...hands, typed: true, lost: "https://shop.example/a?b" } });
  assert.match(page.at("warned").textContent, /text you leave here/u);
  assert.equal(page.at("open").textContent, "Open shop.example");
  page.at("open").click();
  page.at("finish").click();
  page.say({ ...idle, note: "returned" });
  assert.deepEqual([page.status(), page.at("stop").disabled], ["Given back", false]);
  assert.match(page.at("note").textContent, /^Tell the AI to continue\. .* 3 min\.$/u);
  page.at("stop").click();
  assert.deepEqual(page.tasks()[0].sent, ['{"open":true}', '{"return":true}', '{"stop":true}']);
  page.say({ ...idle, browser: "saving", startable: false, note: "returned" });
  assert.equal(page.status(), "Saving the browser");
  page.say({ ...idle, browser: "stopped", screen: null, note: "returned" });
  assert.deepEqual([page.status(), page.at("desk").hidden], ["Browser stopped", true]);
  page.say({ ...idle, note: "late" });
  assert.match(page.at("note").textContent, /^No input/u);
});

test("the last picture stays until the next screen is there", () => {
  const page = openTask();
  page.say(acting);
  const back = { ...idle, note: "returned" };
  page.say({ ...back, screen: null });
  assert.deepEqual([page.frames(), page.at("desk").hidden], [["/task/1/act/h1/"], false]);
  page.say({ ...back, screen: 2 });
  assert.deepEqual(page.frames(), ["/task/1/look/", "/task/1/act/h1/"]);
  // Selkies can start once more before that.
  page.say({ ...back, screen: 3 });
  page.paint();
  assert.deepEqual(page.frames(), ["/task/1/look/"]);
  page.say({ ...back, screen: null });
  page.paint();
  assert.deepEqual(page.frames(), ["/task/1/look/"]);
  page.paint({ after: 10_000 });
  assert.deepEqual([page.frames(), page.at("desk").hidden], [[], true]);
});

test("no two screens of one takeover are there at once", () => {
  const page = openTask();
  page.say(acting);
  const [first] = page.at("desk").children;
  page.say({ ...acting, screen: null });
  page.say({ ...acting, screen: 2 });
  assert.deepEqual(page.frames(), ["/task/1/act/h1/"]);
  assert.notEqual(page.at("desk").children[0], first);
  assert.equal(page.status(), "You are in control");
});

test("a page that acted comes back with its hand and starts nothing", () => {
  const page = openTask();
  page.say(acting);
  const [first] = page.tasks();
  first.close();
  // Nothing that needs the connection is left.
  assert.equal(page.status(), "Reconnecting");
  assert.deepEqual(page.shown("start", "finish", "open", "stop", "border"), []);
  assert.equal(page.at("desk").inert, true);
  const frames = page.frames();
  page.later.shift()();
  assert.equal(page.tasks()[1].url, "wss://lustret.example/task/1/live/h1");
  page.say(acting);
  assert.deepEqual([page.frames(), page.at("desk").inert], [frames, false]);

  page.tasks()[1].close();
  page.later.shift()();
  page.say({ ...idle, startable: false, control: "other" });
  assert.deepEqual([page.status(), page.tasks()[2].sent], ["On another screen", []]);
  assert.equal(page.at("desk").inert, true);
  // A picture that never comes does not keep the old one there.
  page.paint({ after: 10_000, painted: false });
  assert.deepEqual(page.frames(), ["/task/1/look/"]);
  page.tasks()[2].close();
  page.later.shift()();
  assert.equal(page.tasks()[3].url, "wss://lustret.example/task/1/live");
});

test("a browser that did not start says why", () => {
  const page = openTask();
  const stopped = { ...idle, browser: "stopped", screen: null };
  page.say({ ...stopped, request });
  assert.deepEqual([page.status(), page.at("told").textContent], ["AI needs you", "Solve it"]);
  page.say({ ...stopped, note: { refused: "profile_in_use", freeAt: Date.now() } });
  assert.match(page.at("text").textContent, /uses "shop"\. Free at about \d\d:\d\d\.$/u);
  assert.equal(page.at("boot").textContent, "Retry");
  page.at("boot").click();
  assert.deepEqual(page.tasks()[0].sent, ['{"start":true}']);
  // Once a browser runs, that is what counts.
  page.say({ ...working, note: { refused: "profile_in_use" } });
  assert.equal(page.status(), "Script running");
  page.say({ over: true, note: { refused: "no_task" } });
  assert.deepEqual([page.status(), page.at("boot").hidden], ["Not in use", true]);
});

test("the page gives up after some lost connections", () => {
  const page = openTask();
  for (let left = 5; left > 0; left -= 1) {
    page.tasks().at(-1).close();
    page.later.shift()();
  }
  page.tasks().at(-1).close();
  assert.equal(page.later.length, 0);
  assert.deepEqual([page.at("boot").hidden, page.status()], [false, "No connection"]);
  page.at("boot").click();
  assert.equal(page.reloads, 1);
});

const own = { task: "1", profile: "shop", state: "working", running: true };
const waiting = { ...own, running: false, state: "asking" };

test("the page of a profile follows whichever task uses it", () => {
  const page = openProfile();
  page.list({ ...own, task: "9", profile: "other" });
  assert.equal(page.tasks().length, 0);
  assert.equal(page.status(), "Not in use");

  page.list(own);
  page.say(working);
  assert.deepEqual(page.frames(), ["/task/1/look/"]);
  // It stays while nothing else runs, and says that another task waits.
  page.list({ ...waiting, task: "2" }, waiting);
  assert.equal(page.tasks().length, 1);
  assert.deepEqual(
    [page.at("mark").hidden, page.at("all").title],
    [false, "Profiles, 1 needs you"],
  );
  assert.equal(page.window.document.title, "AI needs you – Lustret");

  page.list({ ...own, task: "2" }, waiting);
  assert.equal(page.tasks()[1].url, "wss://lustret.example/task/2/live");
  assert.equal(page.tasks()[0].readyState, 3);
  assert.deepEqual(page.frames(), []);
  page.say({ ...idle, request });
  assert.equal(page.at("message").textContent, "Solve it");
  // Not even a late message of the first task changes that.
  page.tasks()[0].say({ over: true, note: null });
  assert.equal(page.at("message").textContent, "Solve it");

  // A page that is left alone keeps the request and the button, and wakes no task.
  const stopped = { ...idle, browser: "stopped", screen: null, request };
  page.list({ ...waiting, task: "2" });
  page.say(stopped);
  page.tasks()[1].close("idle");
  page.list({ ...waiting, task: "2" }, { ...own, profile: null });
  assert.deepEqual([page.later.length, page.tasks().length], [0, 2]);
  assert.deepEqual(page.shown("told", "boot"), ["told", "boot"]);
  page.at("boot").click();
  assert.deepEqual(page.tasks()[2].sent, []);
  page.say(stopped);
  assert.deepEqual(page.tasks()[2].sent, ['{"start":true}']);
  page.say(stopped);
  assert.equal(page.tasks()[2].sent.length, 1);
  // A press counts only until the connection is lost.
  page.tasks()[2].close("idle");
  page.at("boot").click();
  page.tasks()[3].close();
  page.later.shift()();
  page.say(stopped);
  assert.deepEqual(page.tasks()[4].sent, []);
  // Something new there is a reason to ask again.
  page.tasks()[4].close("idle");
  page.list({ ...own, task: "2" });
  assert.equal(page.tasks().length, 6);
});

test("a page left alone learns that its task has ended", () => {
  const page = openTask();
  page.list(waiting);
  page.say({ ...idle, screen: null, request });
  page.tasks()[0].close("idle");
  page.list(waiting);
  assert.equal(page.tasks().length, 1);
  page.list({ ...own, task: "2" });
  page.say({ over: true, note: null });
  assert.equal(page.tasks()[2].url, "wss://lustret.example/task/2/live");
  // Neither task comes back, whatever the list still has.
  page.list({ ...own, task: "2" }, waiting);
  page.say({ over: true, note: null });
  page.list({ ...own, task: "2" }, waiting);
  assert.equal(page.tasks().length, 3);
});

test("a page without any connection offers to load it again", () => {
  const page = openProfile();
  page.list();
  for (let left = 6; left > 0; left -= 1) {
    page.lists().at(-1).close();
    page.later.shift()();
  }
  assert.deepEqual([page.at("boot").hidden, page.status()], [false, "No connection"]);
  page.list();
  assert.deepEqual([page.at("boot").hidden, page.status()], [true, "Not in use"]);
});

test("a page finds its task again after a long loss", () => {
  const page = openProfile();
  page.list(own);
  page.say(acting);
  for (let left = 6; left > 0; left -= 1) {
    page.tasks().at(-1).close();
    page.later.shift()?.();
  }
  assert.equal(page.status(), "No connection");
  page.lists()[0].close();
  page.later.shift()();
  page.list({ ...own, state: "away" });
  assert.equal(page.tasks().at(-1).url, "wss://lustret.example/task/1/live/h1");
  page.say(acting);
  assert.equal(page.at("finish").hidden, false);
  // Neither side of a lost connection may know of it.
  const before = page.tasks().length;
  page.lists()[1].close();
  page.later.shift()();
  page.list({ ...own, state: "owner" });
  assert.equal(page.tasks().length, before + 1);
  assert.equal(page.tasks()[before - 1].readyState, 3);
});

test("the page of a task goes on to the next task of its profile", () => {
  const page = openTask();
  const next = { ...own, task: "2" };
  page.say(acting);
  page.list(next, own);
  page.say(idle);
  assert.equal(page.tasks().length, 1);
  page.say({ over: true, note: null });
  assert.equal(page.tasks()[1].url, "wss://lustret.example/task/2/live");
  assert.equal(page.address, "/profile/shop");
  // The list can have the first task for a while. That is no way back.
  page.say(idle);
  page.list(next, { ...own, running: false });
  assert.equal(page.tasks().length, 2);

  const unnamed = openTask();
  unnamed.say({ ...idle, profile: null });
  unnamed.say({ over: true, note: null });
  unnamed.list({ ...next, profile: null });
  assert.deepEqual([unnamed.tasks().length, unnamed.status()], [1, "Ended"]);
});

test("the list's button goes on with a takeover once", () => {
  const stored = { take: "/task/1" };
  const page = openTask({ stored });
  page.say({ ...idle, startable: false, control: "away" });
  page.say({ ...idle, startable: false, control: "away" });
  assert.deepEqual(page.tasks()[0].sent, ['{"start":true}']);
  assert.deepEqual(stored, {});
  const other = openTask({ stored: { take: "/task/2" } });
  other.say({ ...idle, control: "away" });
  assert.deepEqual(other.tasks()[0].sent, []);
});

test("the panel keeps clear of what Selkies has at the edges", () => {
  const stored = {};
  const page = openTask({ stored });
  const drag = (from, to) => {
    page.place();
    page.at("grip").send("pointerdown", pointer(from));
    page.at("grip").send("pointermove", pointer(to));
    page.at("grip").send("pointerup", pointer(to));
    return page.place();
  };
  page.resized();
  const first = page.place();
  assert.equal(first[0], 1280 - 300 - 24);
  // Less than a few pixels is a click.
  assert.deepEqual(drag(first, [first[0] + 2, first[1]]), first);
  assert.equal(stored.panel, undefined);
  assert.deepEqual(drag(first, [-500, -500]), [20, 8]);
  assert.deepEqual(drag([20, 8], [2000, 2000]), [1280 - 300 - 8, 720 - 76 - 46]);
  // Beside the corner the panel can go down to the edge.
  assert.deepEqual(drag(page.place(), [300, 2000]), [300, 720 - 46 - 8]);
  page.at("move").send("keydown", { key: "ArrowRight" });
  assert.deepEqual(page.place(), [324, 720 - 46 - 8]);
  // A panel that grows opens toward the middle, and a new page finds its place.
  Object.assign(page.at("panel"), { height: 200 });
  page.resized();
  assert.deepEqual(page.place(), [324, 720 - 200 - 8]);
  const again = openTask({ stored, width: 390, height: 700 });
  again.resized();
  assert.deepEqual(again.place(), [390 - 300 - 8, 700 - 46 - 60]);
});

const minute = 60_000;
const day = 24 * 60 * minute;
const openList = () => open(list, "/");
const textOf = ({ textContent, children, hidden }) =>
  hidden ? [] : textContent === "" ? children.flatMap(textOf) : [textContent];

test("the first page lists every profile and every other task", () => {
  const now = Date.now();
  const profiles = [
    { name: "old", lastUsed: Date.parse("2026-12-21T12:00:00Z"), keptUntil: null },
    { name: "shop", lastUsed: now, keptUntil: now + day },
  ];
  const tasks = [
    { ...own, since: now - 5 * minute - 1 },
    {
      task: "7",
      profile: null,
      state: "away",
      running: true,
      since: now,
      until: now + 4.5 * minute,
    },
    { ...waiting, task: "3", since: now },
  ];
  const [left, shop, old] = rows({ profiles, tasks });
  assert.deepEqual(
    [left.name, left.state, left.detail(now), left.action, left.href, left.stops],
    ["Unnamed", "You left", "Back to the AI in 4 min", "Take over", "/task/7", "7"],
  );
  assert.deepEqual(
    [shop.state, shop.detail(now), shop.login, shop.stops, shop.busy, shop.href],
    ["Script running", "For 5 min", "In use", "1", true, "/profile/shop"],
  );
  assert.deepEqual(
    [old.state, old.detail(now), old.login, old.stops],
    ["Not in use", "Last used Dec 21", "Not kept", null],
  );
  // A task that waits without a browser has nothing to stop.
  const [asks] = rows({ profiles, tasks: [{ ...waiting, since: now - 2 * day }] });
  assert.deepEqual(
    [asks.state, asks.detail(now), asks.stops],
    ["AI needs you", "2 days ago", null],
  );
});

test("the list stops a browser once and goes on with a takeover", () => {
  const page = openList();
  const profiles = [{ name: "shop", lastUsed: 0, keptUntil: null }];
  const say = (...tasks) => page.lists()[0].say({ browsers: 5, profiles, tasks });
  say();
  assert.equal(page.at("running").textContent, "0 of 5 browsers running");
  assert.deepEqual(page.shown("empty", "filled", "offline"), ["filled"]);
  const [, first] = [page.lists()[0].sent.shift(), page.at("rows").children[0]];
  const [
    ,
    ,
    ,
    ,
    {
      children: [stop, opens],
    },
  ] = first.children;
  assert.equal(stop.hidden, true);
  say({ ...own, state: "idle", since: Date.now() });
  // The same elements stay, so that the focus does too.
  assert.equal(page.at("rows").children[0], first);
  assert.deepEqual([stop.hidden, stop.disabled, opens.textContent], [false, false, "Watch"]);
  page.lists()[0].sent = [];
  page.lists()[0].readyState = 0;
  stop.click();
  assert.deepEqual([stop.disabled, page.lists()[0].sent], [false, []]);
  page.lists()[0].readyState = 1;
  stop.click();
  assert.deepEqual(page.lists()[0].sent, ['{"stop":"1"}']);
  assert.equal(stop.disabled, true);
  // A script was faster.
  say({ ...own, since: 0 });
  say({ ...own, state: "idle", since: 0 });
  assert.equal(stop.disabled, false);
  stop.click();
  say({ ...own, state: "saving", since: 0 });
  assert.equal(stop.hidden, true);
  say({ ...own, state: "away", since: 0, until: Date.now() + minute });
  opens.click();
  assert.equal(page.stored.take, "/profile/shop");
  opens.send("click", { ctrlKey: true });
  assert.equal(page.stored.take, undefined);
  page.lists()[0].close();
  assert.equal(page.at("offline").hidden, false);
});

test("the list shows the statistics of 30 days", () => {
  const page = openList();
  page.list({ task: "7", profile: null, state: "idle", running: true, since: 0, until: null });
  assert.match(page.lists()[0].sent[0], /^\{"statistics":-?\d+\}$/u);
  const start = Date.parse("2026-11-26T00:00:00Z") + new Date().getTimezoneOffset() * minute;
  const days = Array(30).fill(0);
  days[1] = 90 * minute;
  days[29] = 30 * minute;
  const all = { tasks: 3, scripts: 4, scriptTime: 34_000, asked: 2, taken: 1, owner: 5 * minute };
  page.lists()[0].say({ statistics: { start, days, uses: [["7", 90 * minute]], ...all } });
  assert.equal(page.at("total").textContent, "2.0 h");
  assert.equal(page.at("cost").textContent, "Browser time, about $0.08");
  assert.deepEqual([page.at("from").textContent, page.at("to").textContent], ["Nov 26", "Dec 25"]);
  assert.match(page.at("chart").ariaLabel, /highest 1\.5 h on November 27$/u);
  assert(textOf(page.at("rows").children[0]).includes("1.5 h"));
  Object.assign(page.at("chart"), { width: 300 });
  page.at("chart").send("pointermove", { clientX: 15 });
  assert.equal(page.at("day").textContent, "Nov 27: 1.5 h");
  assert.deepEqual(Object.fromEntries(facts(all)), {
    Tasks: "3",
    Scripts: "4",
    "Average script time": "8.5 s",
    "Times the AI asked you": "2",
    "Times you took over": "1",
    "Time in your control": "5 min",
  });
  assert.deepEqual(facts({ ...all, scripts: 0 })[2], ["Average script time", "–"]);
  assert.deepEqual([hours(0), hours(minute), lasted(47 * 60 * minute)], ["0 h", "<0.1 h", "47 h"]);
});

test("a silent end of the list is noticed", () => {
  const page = openList();
  const [ask] = page.intervals.find(([, time]) => time === 20_000);
  ask();
  assert.deepEqual(page.lists()[0].sent, ["ping"]);
  page.lists()[0].say("pong");
  ask();
  ask();
  assert.equal(page.later.length, 1);
  page.later.shift()();
  assert.equal(page.lists().length, 2);
  page.lists()[1].close("login");
  assert.equal(page.reloads, 1);
});
