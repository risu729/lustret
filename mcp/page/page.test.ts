import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "vitest";
import { watch } from "./live.ts";
import { movable } from "./panel.ts";
import { browserTime, facts, hours, rows as rowsOf } from "./rows.ts";
import { open } from "./stage.ts";
import { lasted } from "./tasks.ts";

// An element with as much as the scripts of the pages use.
// It stands in for several kinds of element, so it has no type.
function element(): any {
  const listeners: Record<string, any> = {};
  return {
    children: [],
    style: {},
    prepend(child) {
      this.children.unshift(child);
      child.remove = () => this.children.splice(this.children.indexOf(child), 1);
      child.replaceWith = (other) => {
        other.remove = child.remove;
        this.children[this.children.indexOf(child)] = other;
        child = other;
      };
    },
    // What a canvas has that shows the last picture of Selkies.
    drawn: [],
    getContext() {
      return { scale() {}, fillRect() {}, drawImage: (...picture) => this.drawn.push(picture) };
    },
    setPointerCapture() {},
    addEventListener: (name, listener) => {
      listeners[name] = listener;
    },
    send: (name, event = {}) => listeners[name]({ preventDefault() {}, ...event }),
  };
}

// A window with synthetic connections and time.
function browser(
  pathname,
  { width = 1280, height = 720, stored = {} as Record<string, string> } = {},
) {
  const sockets: any[] = [];
  class WebSocket {
    static OPEN = 1;
    readyState = 1;
    sent: string[] = [];
    #listeners: Record<string, any> = {};
    url: string;
    constructor(url: string) {
      this.url = url;
      sockets.push(this);
    }
    addEventListener(name, listener) {
      this.#listeners[name] = listener;
    }
    send(text) {
      this.sent.push(text);
    }
    open() {
      this.#listeners.open({});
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
  const answers = Promise.withResolvers();
  const page: any = {
    answer: answers.resolve,
    reloads: 0,
    later: [],
    intervals: [],
    sockets,
  };
  page.window = {
    WebSocket,
    fetch: () => answers.promise,
    location: { origin: "https://lustret.example", pathname, reload: () => (page.reloads += 1) },
    devicePixelRatio: 2,
    innerWidth: width,
    innerHeight: height,
    document: { createElement: () => element() },
    localStorage: {
      getItem: (key) => stored[key] ?? null,
      setItem: (key, value) => {
        stored[key] = value;
      },
    },
    ResizeObserver: class {
      constructor(resized) {
        page.resized = resized;
      }
      observe() {}
      disconnect() {}
    },
    addEventListener() {},
    setTimeout: (work) => page.later.push(work),
    clearTimeout: () => page.later.pop(),
    setInterval: (work, time) => page.intervals.push([work, time]),
    clearInterval() {},
  };
  const live = watch(page.window);
  const lists = () => sockets.filter(({ url }) => url.endsWith("example/live"));
  const profiles = [{ id: "shop", name: "My shop", lastUsed: 1, keptUntil: null }];
  const list = (...all) => lists().at(-1)?.say({ browsers: 5, profiles, tasks: all });
  return Object.assign(page, { live, lists, list });
}

// The page of one browser.
function show(page, place, id) {
  const desk = element();
  const tasks = () => page.sockets.filter(({ url }) => url.includes("/task/"));
  const { live, window } = page;
  const draw = (view) => (page.view = view);
  const stage = open(window, { live, place, id, desk, draw, moved: (to) => (page.moved = to) });
  return Object.assign(page, {
    desk,
    stage,
    tasks,
    status: () => page.view.shown.status ?? page.view.shown.title,
    // The frames of the screen, from the back to the front. A last picture has no
    // address.
    frames: () => desk.children.map(({ src }) => src),
    // Time passes until the screen behind has its first picture, or without one.
    paint({ after = 0, painted = true } = {}) {
      const { now } = Date;
      const line = { classList: { contains: () => painted } };
      for (const frame of desk.children)
        frame.contentDocument = { getElementById: () => line, querySelectorAll: () => [] };
      Date.now = () => now() + after;
      try {
        page.intervals.findLast(([, time]) => time === 100)[0]();
      } finally {
        Date.now = now;
      }
    },
    say: (state) => tasks().at(-1).say(state),
  });
}
const openTask = () => show(browser("/task/1"), "task", "1");
const openProfile = () => show(browser("/profile/shop"), "profile", "shop");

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
  assert.equal(page.desk.children[0].allow, "fullscreen");
  assert.equal(page.status(), "Script running");
  assert.deepEqual([page.view.shown.start, page.view.shown.ready], ["plain", false]);
  // A click on the screen says why nothing happens, until something changes.
  page.stage.touch();
  assert.match(page.view.shown.note, /when the script ends/u);
  page.say(idle);
  assert.deepEqual([page.status(), page.view.shown.note], ["Waiting for AI", null]);
  assert.equal(page.view.shown.ready, true);
  page.say({ ...idle, request });
  assert.deepEqual([page.status(), page.view.message], ["AI needs you", "Solve it"]);
  page.stage.start();
  assert.deepEqual(page.tasks()[0].sent, ['{"start":true}']);
  page.say({ ...acting, hands: { ...hands, ready: false } });
  assert.equal(page.status(), "Getting ready");
  assert.deepEqual(page.frames(), ["/task/1/look/"]);
  // The screen to act on loads behind the other one.
  page.say({ ...acting, request });
  assert.deepEqual(page.frames(), ["/task/1/act/h1/", "/task/1/look/"]);
  assert.match(page.desk.children[0].allow, /clipboard-read/u);
  page.paint({ painted: false });
  assert.deepEqual([page.status(), page.view.shown.finish], ["Getting ready", undefined]);
  page.paint();
  assert.deepEqual(page.frames(), ["/task/1/act/h1/"]);
  assert.deepEqual([page.status(), page.view.shown.finish], ["You are in control", true]);
  assert.equal(page.view.shown.start, undefined);
});

test("the page says how sign-ins ended", () => {
  const page = openTask();
  page.say(working);
  assert.deepEqual(page.view.signIns, []);
  const signIns = [
    { site: "login.example", state: "choose_account", reason: null },
    { site: "shop.example", state: "failed", reason: "retry-limit" },
    { site: "code.example", state: "running", reason: "challenge" },
    { site: "robot.example", state: "running", reason: "captcha-shown" },
    { site: "done.example", state: "signed_in", reason: null },
  ];
  page.say({ ...idle, signIns });
  assert.deepEqual(page.view.signIns, [
    "login.example: several accounts match, and the AI has to name one",
    "shop.example: sign-in failed (retry-limit)",
    "code.example: the site asks for more, such as a passkey or a code",
    "robot.example: sign-in waits for a person (captcha-shown)",
    "done.example: signed in",
  ]);
  // Without a connection nobody knows whether that is still so.
  page.tasks().at(-1).close();
  assert.deepEqual(page.view.signIns, []);
});

test("the owner gives the browser back and can stop it at once", () => {
  const page = openTask();
  page.say({ ...acting, hands: { ...hands, typed: true, lost: "https://shop.example/a?b" } });
  assert.match(page.view.warned, /text you leave here/u);
  assert.equal(page.view.lost, "https://shop.example/a?b");
  page.stage.reopen();
  page.stage.finish();
  page.say({ ...idle, note: "returned" });
  assert.deepEqual([page.status(), page.view.shown.stop], ["Given back", true]);
  assert.deepEqual([page.view.warned, page.view.lost], [null, null]);
  assert.deepEqual(
    [page.view.shown.note, page.view.shown.stops],
    ["Tell the AI to continue.", null],
  );
  page.stage.stop();
  assert.deepEqual(page.tasks()[0].sent, ['{"open":true}', '{"return":true}', '{"stop":true}']);
  page.say({ ...idle, browser: "saving", startable: false, note: "returned" });
  assert.equal(page.status(), "Saving the browser");
  page.say({ ...idle, browser: "stopped", screen: null, note: "returned" });
  assert.deepEqual([page.status(), page.view.screen], ["Browser stopped", false]);
  page.say({ ...idle, note: "late" });
  assert.match(page.view.shown.note, /^No input/u);
});

test("the page says when a browser that waits stops", () => {
  const page = openTask();
  const until = new Date(2026, 11, 28, 9, 5).getTime();
  const stops = "The browser stops at 09:05. Logins are kept.";
  const asks = { request: { message: "Solve it" } };
  for (const state of [{}, asks, { note: "returned" }, { note: "failed" }]) {
    page.say({ ...idle, ...state, until });
    assert.equal(page.view.shown.stops, stops);
    page.say({ ...idle, ...state, until: null });
    assert.equal(page.view.shown.stops, null);
  }
});

const picture = (width) => ({
  getBoundingClientRect: () => ({ x: 0, y: 5, width, height: width }),
});

test("the last picture stays until the next screen is there", () => {
  const page = openTask();
  page.say(acting);
  const [frame] = page.desk.children;
  const used = picture(40);
  Object.assign(frame, { clientWidth: 40, clientHeight: 50 });
  frame.contentDocument = { querySelectorAll: () => [picture(0), used] };
  const back = { ...idle, note: "returned" };
  page.say({ ...back, screen: null });
  // Selkies would load its page again, so only a copy of its picture is left.
  const [still] = page.desk.children;
  assert.deepEqual([page.frames(), page.view.screen], [[undefined], true]);
  assert.deepEqual([still.width, still.height], [80, 100]);
  assert.deepEqual(still.drawn, [[used, 0, 5, 40, 40]]);
  page.say({ ...back, screen: null });
  assert.equal(page.desk.children[0], still);
  page.say({ ...back, screen: 2 });
  assert.deepEqual(page.frames(), ["/task/1/look/", undefined]);
  // Selkies can end and start once more before that.
  page.say({ ...back, screen: null });
  assert.equal(page.desk.children.at(-1), still);
  page.say({ ...back, screen: 3 });
  page.paint();
  assert.deepEqual(page.frames(), ["/task/1/look/"]);
  page.say({ ...back, screen: null });
  page.paint();
  assert.deepEqual(page.frames(), [undefined]);
  page.paint({ after: 10_000 });
  assert.deepEqual([page.frames(), page.view.screen], [[], false]);
});

test("no two screens of one takeover are there at once", () => {
  const page = openTask();
  page.say(acting);
  const [first] = page.desk.children;
  page.say({ ...acting, screen: null });
  page.say({ ...acting, screen: 2 });
  assert.deepEqual(page.frames(), ["/task/1/act/h1/", undefined]);
  assert.equal(page.desk.children.includes(first), false);
  assert.equal(page.status(), "Getting ready");
  page.paint();
  assert.equal(page.status(), "You are in control");
});

test("a page that acted comes back with its hand and starts nothing", () => {
  const page = openTask();
  page.say(acting);
  const [first] = page.tasks();
  first.close();
  // Nothing that needs the connection is left.
  assert.deepEqual(page.view.shown, {
    status: "Reconnecting",
    who: "nobody",
    note: "Input is off until it reconnects.",
    faded: true,
  });
  const frames = page.frames();
  page.later.shift()();
  assert.equal(page.tasks()[1].url, "wss://lustret.example/task/1/live/h1");
  page.say(acting);
  assert.deepEqual([page.frames(), page.view.shown.finish], [frames, true]);

  page.tasks()[1].close();
  page.later.shift()();
  page.say({ ...idle, startable: false, control: "other" });
  assert.deepEqual([page.status(), page.tasks()[2].sent], ["On another screen", []]);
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
  assert.deepEqual([page.status(), page.view.shown.urgent], ["AI needs you", true]);
  page.say({ ...stopped, note: { refused: "profile_in_use", freeAt: Date.now() } });
  assert.match(page.view.shown.text, /uses "shop"\. Free at about \d\d:\d\d\.$/u);
  assert.equal(page.view.shown.button, "Retry");
  page.stage.start();
  assert.deepEqual(page.tasks()[0].sent, ['{"start":true}']);
  // One that has stopped by itself says where it was.
  page.say({ ...stopped, lost: "https://a.example/cart" });
  assert.match(page.view.shown.text, /^Last page: a\.example\. Logins come back/u);
  assert.deepEqual([page.status(), page.view.shown.button], ["Browser stopped", "Take over"]);
  // Once a browser runs, that is what counts.
  page.say({ ...working, note: { refused: "profile_in_use" } });
  assert.equal(page.status(), "Script running");
  page.say({ over: true, note: { refused: "no_task" } });
  assert.deepEqual([page.status(), page.view.shown.button], ["Not in use", null]);
});

test("the page gives up after some lost connections", () => {
  const page = openTask();
  for (let left = 5; left > 0; left -= 1) {
    page.tasks().at(-1).close();
    page.later.shift()();
  }
  page.tasks().at(-1).close();
  assert.equal(page.later.length, 0);
  assert.deepEqual([page.view.shown.button, page.status()], ["Reload", "No connection"]);
  page.stage.start();
  assert.equal(page.reloads, 1);
});

const own = { task: "1", profile: "shop", state: "working", running: true };
const waiting = { ...own, running: false, state: "asking" };

test("the page of a profile follows whichever task uses it", () => {
  const page = openProfile();
  page.list({ ...own, task: "9", profile: "other" });
  assert.equal(page.tasks().length, 0);
  assert.equal(page.status(), "Not in use");
  assert.equal(page.view.shown.text, 'The next use of "My shop" shows here.');

  page.list(own);
  page.say(working);
  assert.deepEqual(page.frames(), ["/task/1/look/"]);
  // It stays while nothing else runs.
  page.list({ ...waiting, task: "2" }, waiting);
  assert.equal(page.tasks().length, 1);
  assert.equal(page.window.document.title, "AI needs you – Lustret");

  page.list({ ...own, task: "2" }, waiting);
  assert.equal(page.tasks()[1].url, "wss://lustret.example/task/2/live");
  assert.equal(page.tasks()[0].readyState, 3);
  assert.deepEqual(page.frames(), ["/task/2/look/"]);
  page.say({ ...idle, request });
  assert.equal(page.view.message, "Solve it");
  // Not even a late message of the first task changes that.
  page.tasks()[0].say({ over: true, note: null });
  assert.equal(page.view.message, "Solve it");

  // A page that is left alone keeps the request and the button, and wakes no task.
  const stopped = { ...idle, browser: "stopped", screen: null, request };
  page.list({ ...waiting, task: "2" });
  page.say(stopped);
  page.tasks()[1].close("idle");
  page.list({ ...waiting, task: "2" }, { ...own, profile: null });
  assert.deepEqual([page.later.length, page.tasks().length], [0, 2]);
  assert.deepEqual([page.view.message, page.view.shown.button], ["Solve it", "Take over"]);
  page.stage.start();
  assert.deepEqual(page.tasks()[2].sent, []);
  page.say(stopped);
  assert.deepEqual(page.tasks()[2].sent, ['{"start":true}']);
  page.say(stopped);
  assert.equal(page.tasks()[2].sent.length, 1);
  // A press counts only until the connection is lost.
  page.tasks()[2].close("idle");
  page.stage.start();
  page.tasks()[3].close();
  page.later.shift()();
  page.say(stopped);
  assert.deepEqual(page.tasks()[4].sent, []);
  // Something new there is a reason to ask again.
  page.tasks()[4].close("idle");
  page.list({ ...own, task: "2" });
  assert.equal(page.tasks().length, 6);
});

test("the page of a profile offers to go on after its browser has stopped", () => {
  const page = openProfile();
  const list = (...tasks) => page.lists().at(-1).say({ browsers: 5, profiles: [], tasks });
  const until = Date.now() + 60_000;
  const stopped = {
    task: "1",
    profile: "shop",
    state: "stopped",
    running: false,
    since: null,
    until,
  };
  list({ ...stopped, task: "9", profile: "other" }, stopped);
  assert.equal(page.tasks()[0].url, "wss://lustret.example/task/1/live");
  page.say({ ...idle, browser: "stopped", screen: null });
  assert.deepEqual([page.status(), page.view.shown.button], ["Browser stopped", "Take over"]);
  page.stage.start();
  assert.deepEqual(page.tasks()[0].sent, ['{"start":true}']);
  // One that runs comes first.
  list({ ...own, task: "2" }, stopped);
  assert.equal(page.tasks()[1].url, "wss://lustret.example/task/2/live");
});

test("the screen loads before the task has told its state", () => {
  const page = browser("/profile/shop");
  page.list({ ...own, state: "idle" });
  show(page, "profile", "shop");
  assert.deepEqual([page.frames(), page.status()], [["/task/1/look/"], "Connecting"]);
  assert.equal(page.view.screen, true);
  // It can still be starting, so nothing of it is seen until then.
  const [frame] = page.desk.children;
  assert.equal(frame.style.visibility, "hidden");
  page.say(idle);
  assert.equal(frame.style.visibility, "");
  assert.deepEqual([page.desk.children, page.status()], [[frame], "Waiting for AI"]);
  // Another start of Selkies has another screen.
  page.say({ ...idle, screen: 2 });
  assert.equal(page.desk.children.length, 2);
  // So has one that starts only now.
  const late = browser("/task/1");
  late.list(own);
  show(late, "task", "1");
  const [early] = late.desk.children;
  late.say({ ...working, screen: null });
  late.say(working);
  assert.deepEqual([late.desk.children.length, late.desk.children.includes(early)], [1, false]);
  // A browser that somebody acts in or that stops shows nothing before that.
  for (const state of ["starting", "away", "owner", "saving"]) {
    const other = browser("/task/1");
    other.list({ ...own, state });
    show(other, "task", "1");
    assert.deepEqual([other.frames(), other.view.shown.title], [[], "Connecting"]);
  }
});

test("a page that the owner leaves ends its connection", () => {
  const page = openTask();
  page.list(own);
  page.say(acting);
  page.stage.close();
  assert.deepEqual([page.tasks()[0].readyState, page.frames()], [3, []]);
  assert.equal(page.later.length, 0);
  const { view } = page;
  page.list({ ...own, state: "away" });
  page.tasks()[0].say(idle);
  assert.deepEqual([page.view, page.tasks().length], [view, 1]);
});

test("a page left alone learns that its task has ended", () => {
  const page = openProfile();
  page.list(waiting);
  page.say({ ...idle, screen: null, request });
  page.tasks()[0].close("idle");
  page.list(waiting);
  assert.equal(page.tasks().length, 1);
  page.list({ ...own, task: "2" });
  page.say({ over: true, note: null });
  assert.equal(page.tasks()[1].url, "wss://lustret.example/task/2/live");
  // The task does not come back, whatever the list still has.
  page.list({ ...own, task: "2" });
  assert.deepEqual([page.tasks().length, page.status()], [2, "Not in use"]);

  const task = openTask();
  task.list(waiting);
  task.say({ ...idle, screen: null, request });
  task.tasks()[0].close("idle");
  task.list();
  assert.equal(task.tasks()[1].url, "wss://lustret.example/task/1/live");
});

test("a page without any connection offers to load it again", () => {
  const page = openProfile();
  page.list();
  for (let left = 6; left > 0; left -= 1) {
    page.lists().at(-1).close();
    page.later.shift()();
  }
  assert.deepEqual([page.view.shown.button, page.status()], ["Reload", "No connection"]);
  page.list();
  assert.deepEqual([page.view.shown.button, page.status()], [null, "Not in use"]);
});

test("a page that the owner opens after a long loss connects at once", () => {
  const page = browser("/profile/shop");
  page.list(waiting);
  for (let left = 7; left > 0; left -= 1) {
    page.lists().at(-1).close();
    if (left > 1) page.later.shift()();
  }
  show(page, "profile", "other");
  assert.deepEqual([page.lists().length, page.later.length], [8, 0]);
  assert.equal(page.status(), "Connecting");
  page.list(waiting);
  // There is no such profile.
  assert.equal(page.status(), "Not in the list");
});

test("a page finds its task again after a long loss", () => {
  const page = openProfile();
  page.list(own);
  page.say(acting);
  page.paint();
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
  assert.equal(page.view.shown.finish, true);
  // Neither side of a lost connection may know of it.
  const before = page.tasks().length;
  page.lists()[1].close();
  page.later.shift()();
  page.list({ ...own, state: "owner" });
  assert.equal(page.tasks().length, before + 1);
  assert.equal(page.tasks()[before - 1].readyState, 3);
});

test("the page of a task goes on as the page of its profile", () => {
  const page = openTask();
  const next = { ...own, task: "2" };
  page.say(acting);
  page.list(next, own);
  page.say(idle);
  assert.deepEqual([page.tasks().length, page.moved], [1, undefined]);
  page.say({ over: true, note: null });
  assert.deepEqual([page.tasks().length, page.moved], [1, "shop"]);
  // The list can have the first task for a while. That is no way back.
  page.stage.close();
  page.list(own);
  show(page, "profile", "shop");
  assert.deepEqual([page.tasks().length, page.status()], [1, "Not in use"]);
  page.list(next, own);
  assert.equal(page.tasks()[1].url, "wss://lustret.example/task/2/live");

  const unnamed = openTask();
  unnamed.say({ ...idle, profile: null });
  unnamed.say({ over: true, note: null });
  unnamed.list({ ...next, profile: null });
  assert.deepEqual([unnamed.tasks().length, unnamed.status()], [1, "Ended"]);
  assert.equal(unnamed.moved, undefined);
});

test("the list's button goes on with a takeover once", () => {
  const page = browser("/task/1");
  page.live.wanted = "/task/1";
  show(page, "task", "1");
  page.say({ ...idle, startable: false, control: "away" });
  page.say({ ...idle, startable: false, control: "away" });
  assert.deepEqual(page.tasks()[0].sent, ['{"start":true}']);
  assert.equal(page.live.wanted, null);
  const other = browser("/task/1");
  other.live.wanted = "/task/2";
  show(other, "task", "1");
  other.say({ ...idle, control: "away" });
  assert.deepEqual(other.tasks()[0].sent, []);
});

const pixels = (text) => Number(text.replace("px", ""));
const pointer = ([clientX, clientY]) => ({ clientX, clientY, pointerId: 1, target: null });

function panelOf(page, clicked = () => {}) {
  const [grip, handle] = [element(), element()];
  const panel = Object.assign(element(), { width: 300, height: 46 });
  const place = () => {
    const { left, right, top, bottom } = panel.style;
    const { innerWidth, innerHeight } = page.window;
    return [
      left === "auto" ? innerWidth - pixels(right) - panel.width : pixels(left ?? "0px"),
      top === "auto" ? innerHeight - pixels(bottom) - panel.height : pixels(top ?? "0px"),
    ];
  };
  panel.getBoundingClientRect = () => {
    const [x, y] = place();
    return { x, y, width: panel.width, height: panel.height };
  };
  movable(page.window, { panel, grip, handle, clicked });
  return { panel, grip, handle, place };
}

test("the panel keeps clear of what Selkies has at the edges", () => {
  const stored: Record<string, string> = {};
  const page = browser("/task/1", { stored });
  let clicks = 0;
  const { panel, grip, handle, place } = panelOf(page, () => (clicks += 1));
  const drag = (from, to) => {
    grip.send("pointerdown", pointer(from));
    grip.send("pointermove", pointer(to));
    grip.send("pointerup", pointer(to));
    return place();
  };
  page.resized();
  const first = place();
  assert.equal(first[0], 1280 - 300 - 24);
  // Less than a few pixels is a click.
  assert.deepEqual(drag(first, [first[0] + 2, first[1]]), first);
  assert.deepEqual([stored.panel, clicks], [undefined, 1]);
  assert.deepEqual(drag(first, [-500, -500]), [20, 8]);
  assert.deepEqual(drag([20, 8], [2000, 2000]), [1280 - 300 - 8, 720 - 76 - 46]);
  // Beside the corner the panel can go down to the edge.
  assert.deepEqual(drag(place(), [300, 2000]), [300, 720 - 46 - 8]);
  handle.send("keydown", { key: "ArrowRight" });
  assert.deepEqual([place(), clicks], [[324, 720 - 46 - 8], 1]);
  // A panel that grows opens toward the middle, and a new page finds its place.
  panel.height = 200;
  page.resized();
  assert.deepEqual(place(), [324, 720 - 200 - 8]);
  const again = browser("/task/1", { stored, width: 390, height: 700 });
  const small = panelOf(again);
  again.resized();
  assert.deepEqual(small.place(), [390 - 300 - 8, 700 - 46 - 60]);
});

// A row needs only some fields of a task.
const rows = (all: any) => rowsOf(all);

const minute = 60_000;
const day = 24 * 60 * minute;

test("the first page lists every profile and every other task", () => {
  const now = Date.now();
  const profiles = [
    { id: "old", name: "My shop", lastUsed: Date.parse("2026-12-21T12:00:00Z"), keptUntil: null },
    { id: "shop-0123-456", name: "My shop", lastUsed: now, keptUntil: now + day },
    { id: "new", name: "New", lastUsed: null, keptUntil: null },
  ];
  const used = { profile: "shop-0123-456" };
  const tasks = [
    { ...own, ...used, since: now - 5 * minute - 1 },
    { ...own, task: "7", profile: null, state: "away", since: now, until: now + 4.5 * minute },
    { ...waiting, ...used, task: "3", since: now },
  ];
  const [left, shop, old, fresh] = rows({ profiles, tasks });
  assert.deepEqual(
    [left.name, left.state, left.detail(now), left.action, left.kept, left.id, left.stops],
    ["Unnamed", "You left", "Back to the AI in 4 min", "Take over", false, "7", "7"],
  );
  assert.deepEqual(
    [shop.state, shop.detail(now), shop.login, shop.stops, shop.busy, shop.kept, shop.id],
    ["Script running", "For 5 min", "In use", "1", true, true, "shop-0123-456"],
  );
  assert.deepEqual(
    [old.state, old.detail(now), old.login, old.stops],
    ["Not in use", "Last used Dec 21", "Not kept", null],
  );
  assert.equal(fresh.detail(now), "Not used yet");
  const until = new Date(2026, 11, 28, 21, 5).getTime();
  const [waits] = rows({ profiles, tasks: [{ ...own, state: "idle", since: now, until }] });
  assert.equal(waits.detail(now), "For 0 s, stops at 21:05");
  // Its profile is gone, but its owner can still end it.
  const [gone] = rows({ profiles, tasks: [{ ...waiting, profile: "gone" }] });
  assert.deepEqual([gone.name, gone.kept, gone.id], ["Unnamed", false, waiting.task]);
  // A task that waits without a browser has nothing to stop.
  const [asks] = rows({ profiles, tasks: [{ ...waiting, ...used, since: now - 2 * day }] });
  assert.deepEqual(
    [asks.state, asks.detail(now), asks.stops],
    ["AI needs you", "2 days ago", null],
  );
});

test("the list keeps a browser that has stopped while it can start again", () => {
  const now = Date.now();
  const profiles = [{ id: "shop", name: "My shop", lastUsed: now, keptUntil: now + 20 * day }];
  const page = browser("/");
  const stopped = [
    { task: "7", profile: null, until: Date.parse("2099-12-21T12:00:00Z") },
    { task: "8", profile: "shop", until: now + 90 * minute },
    { task: "9", profile: null, until: now - 1 },
  ].map((one) => Object.assign(one, { state: "stopped", running: false, since: null }));
  const tasks = [{ ...own, profile: null }, ...stopped];
  page.lists()[0].say({ browsers: 5, profiles, tasks });
  const [script, shop, unnamed, ...more] = rows(page.live.get().all);
  assert.equal(script.state, "Script running");
  assert.deepEqual(
    [shop.state, shop.detail(now), shop.action, shop.stops, shop.kept, shop.id],
    ["Stopped", "You can go on for 1 h", "Open", null, true, "shop"],
  );
  assert.deepEqual(more, []);
  // Its logins end with it.
  assert.deepEqual([unnamed.id, unnamed.kept, unnamed.login], ["7", false, "Dec 21"]);
  assert.equal(page.window.document.title, "Lustret");
});

test("the list shows the statistics of 30 days", () => {
  const page = browser("/");
  page.list(own);
  assert.equal(page.live.send({ statistics: -540 }), true);
  const start = Date.parse("2026-11-26T00:00:00Z") + new Date().getTimezoneOffset() * minute;
  const days = Array(30).fill(0);
  days[1] = 90 * minute;
  days[29] = 30 * minute;
  const all = { tasks: 3, scripts: 4, scriptTime: 34_000, asked: 2, taken: 1, owner: 5 * minute };
  page.lists()[0].say({ statistics: { start, days, uses: [["7", 90 * minute]], ...all } });
  const { statistics, all: tasks } = page.live.get();
  assert.equal(tasks.tasks.length, 1);
  const { total, cost, label, days: dated } = browserTime(statistics);
  assert.deepEqual([total, cost], ["2.0 h", "Browser time, about $0.11"]);
  assert.match(label, /highest 1\.5 h on November 27$/u);
  assert.deepEqual(
    [dated.at(0), dated.at(-1)].map((each) => new Date(each?.at ?? 0).getDate()),
    [26, 25],
  );
  assert.equal(browserTime({ start, days: Array(30).fill(0) }).label, "No browser has run");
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

test("the list can come before its connection says anything", async () => {
  const page = openProfile();
  assert.equal(page.status(), "Connecting");
  const all = { browsers: 5, profiles: [], tasks: [{ ...own, state: "idle" }] };
  page.answer(Response.json(all));
  await setImmediate();
  assert.deepEqual([page.frames(), page.tasks().length], [["/task/1/look/"], 1]);
  assert.equal(page.live.get().connected, false);
  page.lists()[0].open();
  assert.equal(page.live.get().connected, true);
  page.lists()[0].close();
  assert.equal(page.live.get().connected, false);
  // What the connection says is never older.
  const other = openProfile();
  other.list();
  other.answer(Response.json(all));
  await setImmediate();
  assert.deepEqual([other.status(), other.tasks().length], ["Not in use", 0]);
});

test("a silent end of the list is noticed", () => {
  const page = browser("/");
  const [ask] = page.intervals.find(([, time]) => time === 20_000);
  ask();
  assert.deepEqual(page.lists()[0].sent, ["ping"]);
  page.lists()[0].say("pong");
  ask();
  ask();
  assert.deepEqual([page.later.length, page.live.get().losses], [1, 1]);
  assert.equal(page.live.send({ stop: "1" }), false);
  page.later.shift()();
  page.list();
  const { losses, returns } = page.live.get();
  assert.deepEqual([page.lists().length, losses, returns], [2, 0, 1]);
  page.lists()[1].close("login");
  assert.equal(page.reloads, 1);
});
