import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const script = await readFile(new URL("page/page.js", import.meta.url), "utf8");
const html = await readFile(new URL("page/page.html", import.meta.url), "utf8");

// The page's script with synthetic elements and connections.
function open() {
  const elements = new Map();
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
      this.#listeners.message({ data: JSON.stringify(state) });
    }
    close(reason = "") {
      this.readyState = 3;
      this.#listeners.close({ reason });
    }
  }
  const page = { reloads: 0, sockets, later };
  runInNewContext(script, {
    document: { getElementById: (id) => elements.get(id) },
    location: {
      origin: "https://lustret.example",
      pathname: "/task/1",
      reload: () => (page.reloads += 1),
    },
    setTimeout: (work) => later.push(work),
    WebSocket,
  });
  return Object.assign(page, {
    at: (id) => elements.get(id),
    status: () => elements.get("status").textContent,
    shown: () => [...elements].filter(([, { hidden }]) => !hidden).map(([id]) => id),
    say: (state) => sockets.at(-1).say(state),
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
const hands = { ready: true, typed: false, lost: null, hand: "h1" };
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
  assert.deepEqual(page.sockets[0].sent, ['{"start":true}']);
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
  const [first] = page.sockets;
  first.close();
  // Nothing that needs the connection is left.
  for (const id of ["start", "before", "finish", "lost"]) assert.equal(page.at(id).hidden, true);
  assert.deepEqual([page.at("ending").open, page.at("desk").inert], [false, true]);
  const { src } = page.at("desk");
  page.later.shift()();
  assert.equal(page.sockets[1].url, "wss://lustret.example/task/1/live/h1");
  page.say(acting);
  assert.deepEqual([page.at("desk").src, page.at("desk").inert], [src, false]);

  page.sockets[1].close();
  page.later.shift()();
  page.say({ ...idle, startable: false, control: "other" });
  assert.deepEqual(page.sockets[2].sent, []);
  assert.equal(page.at("desk").src, "/task/1/look/");
  page.sockets[2].close();
  page.later.shift()();
  assert.equal(page.sockets[3].url, "wss://lustret.example/task/1/live");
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
    page.sockets.at(-1).close();
    page.later.shift()();
  }
  page.sockets.at(-1).close();
  assert.equal(page.later.length, 0);
  assert.deepEqual([page.at("start").hidden, page.status()], [false, "接続できません。"]);
  page.at("start").click();
  assert.equal(page.reloads, 1);
});
