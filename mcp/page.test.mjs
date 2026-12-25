import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const script = await readFile(new URL("page/page.js", import.meta.url), "utf8");
const html = await readFile(new URL("page/page.html", import.meta.url), "utf8");

const created = (tag) => ({
  tag,
  children: [],
  append(...children) {
    this.children.push(...children);
  },
});

// The page's script at one address, with synthetic elements and connections.
function open(pathname = "/task/1") {
  const elements = new Map();
  const intervals = [];
  for (const [tag, id] of html.matchAll(/<[^>]*\bid="(\w+)"[^>]*>/gu)) {
    const listeners = {};
    elements.set(id, {
      hidden: /\shidden\b/u.test(tag),
      textContent: "",
      classList: { toggle() {} },
      focus() {},
      showModal() {
        this.open = true;
      },
      close() {
        this.open = false;
      },
      removeAttribute(name) {
        delete this[name];
      },
      addEventListener: (name, listener) => {
        listeners[name] = listener;
      },
      click: () => listeners.click(),
      replaceChildren(...children) {
        this.children = children;
      },
    });
  }
  const sockets = [];
  const later = [];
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
  const page = { reloads: 0, sockets, later, intervals, address: pathname };
  page.document = { getElementById: (id) => elements.get(id), createElement: created };
  runInNewContext(script, {
    document: page.document,
    history: {
      replaceState(_state, _title, address) {
        page.address = address;
      },
    },
    location: {
      origin: "https://lustret.example",
      pathname,
      reload: () => (page.reloads += 1),
    },
    setTimeout: (work) => later.push(work),
    setInterval: (work) => intervals.push(work),
    clearInterval() {},
    WebSocket,
  });
  return Object.assign(page, {
    at: (id) => elements.get(id),
    status: () => elements.get("status").textContent,
    shown: () => [...elements].filter(([, { hidden }]) => !hidden).map(([id]) => id),
    // The connections to the list of all tasks, and those to a task.
    list: (...tasks) =>
      page
        .lists()
        .at(-1)
        .say({ profiles: ["shop"], tasks }),
    lists: () => sockets.filter(({ url }) => url.endsWith("example/live")),
    tasks: () => sockets.filter(({ url }) => url.includes("/task/")),
    say: (state) => page.tasks().at(-1).say(state),
  });
}

const idle = {
  browser: "running",
  working: false,
  request: null,
  startable: true,
  control: null,
  screen: 1,
  note: null,
};
const request = { message: "Solve it", address: null };
const hands = { ready: true, typed: false, sent: false, lost: null, hand: "h1" };
const acting = { ...idle, startable: false, control: "you", hands };

test("the page shows the browser and offers a start only between scripts", () => {
  const page = open();
  page.say({ ...idle, working: true, startable: false });
  assert.equal(page.at("desk").src, "/task/1/look/");
  assert.equal(page.at("desk").allow, "fullscreen");
  assert.equal(page.at("start").hidden, true);
  page.say(idle);
  // The warning is there without a request too.
  assert.deepEqual([page.at("start").hidden, page.at("before").hidden], [false, false]);
  assert.equal(page.at("asked").hidden, true);
  page.say({ ...idle, request });
  assert.equal(page.at("message").textContent, "Solve it");
  page.at("start").click();
  assert.deepEqual(page.tasks()[0].sent, ['{"start":true}']);
  page.say({ ...acting, screen: 2, hands: { ...hands, ready: false } });
  assert.equal(page.at("desk").src, "/task/1/look/");
  assert.equal(page.at("desk").allow, "fullscreen");
  page.say(acting);
  assert.equal(page.at("desk").src, "/task/1/act/h1/");
  assert.match(page.at("desk").allow, /clipboard-read/u);
  assert.deepEqual([page.at("start").hidden, page.at("finish").hidden], [true, false]);
});

test("a page that acted comes back with its hand and starts nothing", () => {
  const page = open();
  page.say(acting);
  page.at("finish").click();
  const [first] = page.tasks();
  first.close();
  // Nothing that needs the connection is left.
  for (const id of ["start", "before", "finish", "lost"]) assert.equal(page.at(id).hidden, true);
  assert.deepEqual([page.at("ending").open, page.at("desk").inert], [false, true]);
  const { src } = page.at("desk");
  page.later.shift()();
  assert.equal(page.tasks()[1].url, "wss://lustret.example/task/1/live/h1");
  page.say(acting);
  assert.deepEqual([page.at("desk").src, page.at("desk").inert], [src, false]);

  page.tasks()[1].close();
  page.later.shift()();
  page.say({ ...idle, startable: false, control: "other" });
  assert.deepEqual(page.tasks()[2].sent, []);
  assert.equal(page.at("desk").src, "/task/1/look/");
  page.tasks()[2].close();
  page.later.shift()();
  assert.equal(page.tasks()[3].url, "wss://lustret.example/task/1/live");
});

const says = (state) => {
  const page = open();
  page.say(state);
  return page.status();
};

test("the page says how a takeover and a task ended", () => {
  assert.match(says({ ...idle, note: "returned" }), /AI に戻しました/u);
  assert.match(says({ ...idle, startable: false, note: "returned" }), /操作を終えています/u);
  assert.match(says({ over: "ended", note: "late" }), /しばらく操作.*タスクを終えました/u);
  assert.match(says({ over: "ended", note: "lost" }), /^画面を表示できなくなった/u);
  // An older note says nothing about a task that is over.
  for (const note of [null, "returned", "failed", { refused: "no_task" }])
    assert.match(says({ over: "no_task", note }), /^このタスクは終わっているか/u);
});

test("the page gives up after some lost connections", () => {
  const page = open();
  for (let left = 5; left > 0; left -= 1) {
    page.tasks().at(-1).close();
    page.later.shift()();
  }
  page.tasks().at(-1).close();
  assert.equal(page.later.length, 0);
  assert.deepEqual([page.at("start").hidden, page.status()], [false, "接続できません。"]);
  page.at("start").click();
  assert.equal(page.reloads, 1);
});

const own = { task: "1", profile: "shop", state: "working", running: true };
const text = (node) =>
  typeof node === "string" ? node : (node.textContent ?? node.children.map(text).join(""));
const shownIn = (page, id) => page.at(id).children.map(text);

test("the page of a profile follows whichever task uses it", () => {
  const page = open("/profile/shop");
  page.list({ ...own, task: "9", profile: "other" });
  assert.equal(page.tasks().length, 0);
  assert.match(page.status(), /使っているタスクはありません/u);

  page.list(own);
  page.say({ ...idle, profile: "shop", working: true, startable: false });
  assert.equal(page.at("desk").src, "/task/1/look/");
  // It stays while nothing else runs, and says that another task waits.
  const waiting = { ...own, running: false, state: "asking" };
  page.list({ ...waiting, task: "2" }, waiting);
  assert.equal(page.tasks().length, 1);
  assert.deepEqual([page.at("others").hidden, page.document.title], [false, "操作待ち – Lustret"]);

  page.list({ ...own, task: "2" }, waiting);
  assert.equal(page.tasks()[1].url, "wss://lustret.example/task/2/live");
  assert.equal(page.tasks()[0].readyState, 3);
  assert.equal(page.at("desk").src, undefined);
  page.say({ ...idle, profile: "shop", request });
  assert.equal(page.at("message").textContent, "Solve it");
  // Not even a late message of the first task changes that.
  page.tasks()[0].say({ over: "ended", note: null });
  assert.equal(page.at("message").textContent, "Solve it");

  // A page that is left alone keeps the request and the button, and wakes no task.
  const stopped = { ...idle, browser: "stopped", screen: null, profile: "shop", request };
  page.list({ ...waiting, task: "2" });
  page.say(stopped);
  page.tasks()[1].close("idle");
  page.list({ ...waiting, task: "2" }, { ...own, profile: null });
  assert.deepEqual([page.later.length, page.tasks().length], [0, 2]);
  assert.deepEqual([page.at("asked").hidden, page.at("start").hidden], [false, false]);
  page.at("start").click();
  assert.deepEqual(page.tasks()[2].sent, []);
  page.say(stopped);
  assert.deepEqual(page.tasks()[2].sent, ['{"start":true}']);
  page.say(stopped);
  assert.equal(page.tasks()[2].sent.length, 1);
  // A press counts only for a moment, and a second one changes nothing.
  page.tasks()[2].close("idle");
  page.at("start").click();
  assert.equal(page.at("start").hidden, true);
  page.tasks()[3].close();
  page.later.shift()();
  page.say(stopped);
  assert.deepEqual(page.tasks()[4].sent, []);
  // Or until something changes there.
  page.tasks()[4].close("idle");
  page.list({ ...own, task: "2" });
  assert.equal(page.tasks().length, 6);
});

test("a page left alone learns that its task has ended", () => {
  const page = open();
  const waiting = { ...own, running: false, state: "asking" };
  page.list(waiting);
  page.say({ ...idle, profile: "shop", screen: null, request });
  page.tasks()[0].close("idle");
  page.list(waiting);
  assert.equal(page.tasks().length, 1);
  page.list({ ...own, task: "2" });
  page.say({ over: "no_task", note: null });
  assert.equal(page.tasks()[2].url, "wss://lustret.example/task/2/live");
  // Neither task comes back, whatever the list still has.
  page.list({ ...own, task: "2" }, waiting);
  page.say({ over: "no_task", note: null });
  page.list({ ...own, task: "2" }, waiting);
  assert.equal(page.tasks().length, 3);
});

test("a page without any connection offers to load it again", () => {
  for (const path of ["/", "/profile/shop"]) {
    const page = open(path);
    page.list();
    for (let left = 6; left > 0; left -= 1) {
      page.lists().at(-1).close();
      page.later.shift()();
    }
    assert.deepEqual([page.at("start").hidden, page.status()], [false, "接続できません。"]);
    page.list();
    assert.equal(page.at("start").hidden, true);
    assert.doesNotMatch(page.status(), /接続/u);
  }
});

test("a page finds its task again after a long loss", () => {
  const page = open("/profile/shop");
  page.list(own);
  page.say(acting);
  for (let left = 6; left > 0; left -= 1) {
    page.tasks().at(-1).close();
    page.later.shift()?.();
  }
  assert.equal(page.status(), "接続できません。");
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
  const page = open();
  const next = { ...own, task: "2" };
  page.say({ ...acting, profile: "shop" });
  page.list(next, own);
  page.say({ ...idle, profile: "shop" });
  assert.equal(page.tasks().length, 1);
  page.say({ over: "ended", note: null });
  assert.equal(page.tasks()[1].url, "wss://lustret.example/task/2/live");
  assert.equal(page.address, "/profile/shop");
  // The list can have the first task for a while. That is no way back.
  page.say({ ...idle, profile: "shop" });
  page.list(next, { ...own, running: false });
  assert.equal(page.tasks().length, 2);

  const unnamed = open();
  unnamed.say({ ...idle, profile: null });
  unnamed.say({ over: "ended", note: null });
  unnamed.list({ ...next, profile: null });
  assert.equal(unnamed.tasks().length, 1);
  assert.match(unnamed.status(), /タスクを終えました/u);
});

test("the first page lists every profile and every other task", () => {
  const page = open("/");
  page.list({ ...own, state: "asking" }, { ...own, task: "12345678-9", profile: null });
  assert.equal(page.tasks().length, 0);
  assert.deepEqual(shownIn(page, "profiles"), ["shop あなたの操作を待っています"]);
  assert.deepEqual(shownIn(page, "unnamed"), ["12345678 AI が操作しています"]);
  assert.deepEqual([page.at("list").hidden, page.at("others").hidden], [false, true]);
});

test("a silent end of the list is noticed", () => {
  const page = open("/");
  const [ask] = page.intervals;
  page.list();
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
