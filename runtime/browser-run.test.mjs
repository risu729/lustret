import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { saveIdle, startBrowser } from "./browser-run.mjs";
import { temporaryTask } from "./temporary-task.mjs";
import { sqlite } from "./test-storage.mjs";

const ended = { failed: false, personNeeded: false };
const encode = (text) => new TextEncoder().encode(text);
const uuid = /^close ([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\n$/u;
const unconfirmed = { name: "Error", message: "Unconfirmed browser exit" };
const unavailable = { name: "Error", message: "Unavailable browser" };

// Only exec is synthetic. reply runs when a close request reaches the guest.
function fixture({
  reply = (guest, id) => guest.exit(0, `closed ${id}\n`),
  stdin = {},
  opened = async () => {},
  view = async () => {},
} = {}) {
  const lease = new AbortController();
  const exit = Promise.withResolvers();
  const kept = [];
  const written = [];
  let output;
  let options;
  const guest = {
    lease,
    kept,
    written,
    say: (text) => output.enqueue(encode(text)),
    exit(code, text = "") {
      if (text) guest.say(text);
      output.close();
      exit.resolve(code);
    },
    // A late rejection must stay handled.
    crash: () => exit.reject(new Error("synthetic")),
    options: () => options,
  };
  const container = {
    async exec(argv, given) {
      if (argv.at(-2) === "view") return view(guest, argv.at(-1), given);
      options = given;
      await opened();
      return {
        exitCode: exit.promise,
        stdout: new ReadableStream({
          start(controller) {
            output = controller;
          },
        }),
        stdin: new WritableStream({
          write(chunk) {
            const text = new TextDecoder().decode(chunk);
            written.push(text);
            reply(guest, uuid.exec(text)?.[1], text);
          },
          ...stdin,
        }),
      };
    },
  };
  guest.start = () =>
    startBrowser({ container, lease: lease.signal, waitUntil: (work) => kept.push(work) });
  guest.started = async (text = "started\n") => {
    const starting = guest.start();
    await turn();
    guest.say(text);
    return starting;
  };
  return guest;
}

async function settled(promise) {
  return Promise.race([promise.then(() => true), turn(undefined).then(() => false)]);
}

test("a named acknowledgement, end of output and status zero confirm the exit", async () => {
  const guest = fixture();
  const browser = await guest.started();
  assert.equal(guest.kept.length, 1);
  assert.equal(await settled(guest.kept[0]), false);
  await browser.close();
  assert.equal(guest.written.length, 1);
  assert.match(guest.written[0], uuid);
  assert.equal(await settled(guest.kept[0]), true);
  await assert.rejects(browser.close(), unconfirmed);
  assert.equal(guest.written.length, 1);
});

test("split output is one transcript and requests never share an ID", async () => {
  const ids = await Promise.all(
    [0, 1].map(async () => {
      const guest = fixture({
        reply(g, id) {
          for (const letter of `closed ${id}\n`) g.say(letter);
          g.exit(0);
        },
      });
      const starting = guest.start();
      await turn();
      for (const letter of "started\n") guest.say(letter);
      await (await starting).close();
      return guest.written[0];
    }),
  );
  assert.notEqual(ids[0], ids[1]);
});

const other = "0f8fad5b-d9cb-469f-a165-70867728950e";
for (const [name, reply] of Object.entries({
  "another ID": (g) => g.exit(0, `closed ${other}\n`),
  "no ID": (g) => g.exit(0, "closed\n"),
  "a truncated line": (g, id) => g.exit(0, `closed ${id}`),
  "extra output": (g, id) => g.exit(0, `closed ${id}\nclosed ${id}\n`),
  "no acknowledgement": (g) => g.exit(0),
  "a nonzero status": (g, id) => g.exit(1, `closed ${id}\n`),
})) {
  test(`${name} cannot confirm the exit`, async () => {
    const guest = fixture({ reply });
    const browser = await guest.started();
    await assert.rejects(browser.close(), unconfirmed);
    assert.equal(guest.options().signal.aborted, true);
  });
}

test("an acknowledgement sent before the request is refused", async () => {
  // This side reads the early line before it asks.
  const early = fixture();
  const running = await early.started();
  early.say(`closed ${other}\n`);
  await running.ended;
  assert.equal(early.options().signal.aborted, true);
  await assert.rejects(running.close(), unconfirmed);
  assert.equal(early.written.length, 0);

  // Here the line is still unread when this side asks.
  const unread = fixture({ reply: () => {} });
  const browser = await unread.started();
  unread.say(`closed ${other}\n`);
  await assert.rejects(browser.close(), unconfirmed);
});

test("only the first close request can confirm an exit", async () => {
  const guest = fixture();
  const browser = await guest.started();
  const [first, second] = await Promise.allSettled([browser.close(), browser.close()]);
  assert.equal(first.status, "fulfilled");
  assert.equal(second.status, "rejected");
  assert.equal(guest.written.length, 1);
});

test("an acknowledgement without an exit stays pending until the lease ends", async () => {
  const guest = fixture({ reply: (g, id) => g.say(`closed ${id}\n`) });
  const browser = await guest.started();
  const closing = browser.close();
  closing.catch(() => {});
  assert.equal(await settled(browser.ended), false);
  assert.equal(guest.written.length, 1);
  guest.lease.abort();
  await assert.rejects(closing, unconfirmed);
  await browser.ended;
});

test("a lease lost before the end of a confirmed exit refuses it", async () => {
  const guest = fixture({
    reply(g, id) {
      g.lease.abort();
      g.exit(0, `closed ${id}\n`);
    },
  });
  await assert.rejects((await guest.started()).close(), unconfirmed);

  // The process has exited, but closing its input has not finished.
  const closing = Promise.withResolvers();
  const slow = fixture({ stdin: { close: () => closing.promise } });
  const browser = await slow.started();
  const result = assert.rejects(browser.close(), unconfirmed);
  await browser.ended;
  slow.lease.abort();
  await result;
  closing.resolve();
});

test("a close request that never finishes has its own limit", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const guest = fixture({ reply: () => {} });
  const browser = await guest.started();
  const closing = browser.close();
  closing.catch(() => {});
  await turn();
  t.mock.timers.tick(29_999);
  assert.equal(await settled(browser.ended), false);
  t.mock.timers.tick(1);
  await assert.rejects(closing, unconfirmed);
  assert.equal(guest.options().signal.aborted, true);
});

test("the limit also covers an input that stays open after the exit", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const guest = fixture({ stdin: { close: () => new Promise(() => {}) } });
  const browser = await guest.started();
  const closing = browser.close();
  closing.catch(() => {});
  await browser.ended;
  t.mock.timers.tick(29_999);
  assert.equal(await settled(closing.catch(() => {})), false);
  t.mock.timers.tick(1);
  await assert.rejects(closing, unconfirmed);
});

const clearing = /^clear ([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}) (?:one|two)\.example\n$/u;

test("a site reset reports the supervisor's verdict and the run goes on", async () => {
  const verdicts = ["cleared", "failed"];
  const guest = fixture({
    reply(g, id, text) {
      if (id) return g.exit(0, `closed ${id}\n`);
      const [, asked] = clearing.exec(text);
      for (const letter of `${verdicts.shift()} ${asked}\n`) g.say(letter);
    },
  });
  const browser = await guest.started();
  assert.equal(await browser.clear("one.example"), true);
  assert.equal(await browser.clear("two.example"), false);
  await browser.close();
  assert.equal(guest.written.length, 3);
});

for (const [name, reply] of Object.entries({
  "another ID": (g) => g.say(`cleared ${other}\n`),
  "extra output": (g, _id, text) => g.say(`cleared ${clearing.exec(text)[1]}\ncleared ${other}\n`),
  "a lost supervisor": (g) => g.exit(1),
  "a lost lease": (g) => g.lease.abort(),
})) {
  test(`${name} never confirms a site reset`, { timeout: 5000 }, async () => {
    const guest = fixture({ reply });
    const browser = await guest.started();
    await assert.rejects(browser.clear("one.example"));
    await browser.ended;
    await assert.rejects(browser.close(), unconfirmed);
    assert.equal(guest.written.length, 1);
  });
}

const viewing = /^view ([0-9a-f-]{36})\n$/u;
const showing = (g, id, text) =>
  id ? g.exit(0, `closed ${id}\n`) : g.say(`viewing ${viewing.exec(text)[1]}\n`);
const pipes = () => ({
  exitCode: Promise.resolve(0),
  stdin: new WritableStream(),
  stdout: new ReadableStream(),
});

test("a view has its own connection and the run goes on after it", async () => {
  const connections = [];
  const guest = fixture({
    reply: showing,
    async view(g, id, { signal }) {
      connections.push(id);
      signal.addEventListener("abort", () => g.say(`viewed ${id}\n`), { once: true });
      return pipes();
    },
  });
  const browser = await guest.started();
  const { stdin, stdout, end } = await browser.view();
  assert(stdin instanceof WritableStream && stdout instanceof ReadableStream);
  await assert.rejects(browser.clear("one.example"), unconfirmed);
  await Promise.all([end(), end()]);
  await (await browser.view()).end();
  assert.equal(new Set(connections).size, 2);
  // A close ends the view first.
  browser.view();
  await browser.close();
  assert.equal(guest.written.length, 4);
});

test("a view can be over before its connection opens", async () => {
  const guest = fixture({
    reply(g, id, text) {
      if (id) return showing(g, id);
      const [, asked] = viewing.exec(text);
      g.say(`viewing ${asked}\nviewed ${asked}\n`);
    },
    view: () => Promise.reject(new Error("synthetic")),
  });
  const browser = await guest.started();
  await assert.rejects(browser.view(), { message: "Unavailable view" });
  await browser.close();
});

test("a close does not wait for a connection that never opens", async () => {
  const guest = fixture({
    reply: showing,
    view(g, id, { signal }) {
      signal.addEventListener("abort", () => g.say(`viewed ${id}\n`), { once: true });
      return new Promise(() => {});
    },
  });
  const browser = await guest.started();
  browser.view().catch(() => {});
  await turn();
  await browser.close();
});

test("a run that ends while a view opens ends the view", async () => {
  const guest = fixture({ reply: showing, view: () => new Promise(() => {}) });
  const browser = await guest.started();
  const opening = assert.rejects(browser.view());
  await turn();
  guest.lease.abort();
  await opening;
  await browser.ended;
});

test("a view that nobody can connect to leaves the browser as it is", async () => {
  const guest = fixture({
    reply: showing,
    async view(g, id) {
      setImmediate(() => g.say(`viewed ${id}\n`));
      throw new Error("synthetic");
    },
  });
  const browser = await guest.started();
  await assert.rejects(browser.view(), { message: "Unavailable view" });
  await browser.close();
});

test("a view that never ends ends the run", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const guest = fixture({ reply: showing, view: async () => pipes() });
  const browser = await guest.started();
  const { end } = await browser.view();
  const ending = assert.rejects(end(), { message: "Lost browser" });
  t.mock.timers.tick(60_000);
  await ending;
  await browser.ended;
});

test("only one request at a time reaches the supervisor", async () => {
  const guest = fixture({ reply: () => {} });
  const browser = await guest.started();
  browser.clear("one.example").catch(() => {});
  await assert.rejects(browser.clear("two.example"), unconfirmed);
  assert.equal(guest.written.length, 1);
  guest.lease.abort();
});

test("every hold is pending work until the run ends", async () => {
  const guest = fixture();
  const browser = await guest.started();
  browser.hold();
  assert.equal(guest.kept.length, 2);
  assert.deepEqual(await Promise.all(guest.kept.map(settled)), [false, false]);
  await browser.close();
  assert.deepEqual(await Promise.all(guest.kept.map(settled)), [true, true]);
});

test("a process that arrives after the lease ends is discarded", async () => {
  const opening = Promise.withResolvers();
  let aborted = false;
  const guest = fixture({
    opened: () => opening.promise,
    stdin: {
      abort() {
        aborted = true;
      },
    },
  });
  const starting = assert.rejects(guest.start(), unavailable);
  guest.lease.abort();
  await starting;
  opening.resolve();
  await turn();
  guest.crash();
  await turn();
  assert.equal(aborted, true);
});

test("a crash, a lost lease and a broken input never confirm the exit", async () => {
  const crashed = fixture();
  const first = await crashed.started();
  crashed.exit(0);
  await first.ended;
  await assert.rejects(first.close(), unconfirmed);
  assert.equal(crashed.written.length, 0);

  const lost = fixture();
  const second = await lost.started();
  lost.lease.abort();
  await assert.rejects(second.close(), unconfirmed);
  assert.equal(lost.written.length, 0);

  const broken = fixture({
    stdin: {
      write() {
        throw new Error("synthetic");
      },
    },
  });
  await assert.rejects((await broken.started()).close(), unconfirmed);
});

test("startup needs exactly the ready line before the lease ends", async () => {
  await Promise.all(
    ["other\n", "started\nclosed\n", "\u0000"].map(async (text) => {
      const guest = fixture();
      await assert.rejects(guest.started(text), unavailable);
      assert.equal(guest.options().signal.aborted, true);
      assert.equal(await settled(guest.kept[0]), true);
    }),
  );
  const early = fixture();
  const starting = early.start();
  await turn();
  early.exit(1);
  await assert.rejects(starting, unavailable);

  const silent = fixture();
  const waiting = silent.start();
  await turn();
  silent.lease.abort();
  await assert.rejects(waiting, unavailable);

  const expired = fixture();
  expired.lease.abort();
  await assert.rejects(expired.start(), unavailable);
  assert.equal(expired.options(), undefined);
});

const scope = Object.freeze({ owner: "owner", task: "task", authorization: "generation-1" });
const digest = "a".repeat(64);

async function idleTask(t, options) {
  const { open } = sqlite(t);
  let at = 1_000;
  const advance = (milliseconds) => {
    at += milliseconds;
  };
  const task = temporaryTask(open(), () => at);
  const { next } = task.open(scope);
  const { profile } = task.admit(scope, next, digest);
  const { revision } = task.dispatch(scope, next, profile.revision).profile;
  const guest = fixture(options);
  const browser = await guest.started();
  const steps = [];
  const container = {
    async snapshot() {
      steps.push("snapshot");
      return "saved-handle";
    },
    async stop() {
      steps.push("stop");
    },
  };
  const save = (changes = {}) =>
    saveIdle({
      task,
      scope,
      revision,
      lease: guest.lease.signal,
      browser,
      guest: { ...container, ...changes },
    });
  return { task, next, save, steps, guest, advance };
}

const unsaved = { name: "Error", message: "Unsaved temporary profile" };
const closed = { reason: "no_task" };

test("a confirmed idle stop publishes the snapshot for one resume", async (t) => {
  const { task, next, save, steps, guest } = await idleTask(t);
  // An operation is still outstanding. Nothing may touch the browser.
  await assert.rejects(save(), { message: "Unavailable temporary task" });
  assert.equal(guest.written.length, 0);
  const after = task.complete(scope, next, ended);
  await save();
  assert.deepEqual(steps, ["snapshot", "stop"]);
  assert.equal(task.status(scope).profile.phase, "idle");
  assert.deepEqual(task.admit(scope, after.next, digest).launch, {
    kind: "restore",
    snapshot: "saved-handle",
  });
});

const fail = async () => {
  throw new Error("synthetic");
};
for (const [name, options, changes, expected] of [
  ["an unconfirmed exit", { reply: (g) => g.exit(0, "closed\n") }, {}, ["stop"]],
  ["a failed snapshot", {}, { snapshot: fail }, ["stop"]],
  ["an invalid handle", {}, { snapshot: async () => "" }, ["stop"]],
]) {
  test(`${name} ends the task without a saved profile`, async (t) => {
    const { task, next, save, steps } = await idleTask(t, options);
    task.complete(scope, next, ended);
    await assert.rejects(save(changes), unsaved);
    assert.deepEqual(steps, expected);
    assert.throws(() => task.status(scope), closed);
  });
}

const unstopped = { name: "Error", message: "Unconfirmed guest shutdown" };

test("a failed guest stop ends the task and reaches the caller", async (t) => {
  const { task, next, save } = await idleTask(t);
  task.complete(scope, next, ended);
  await assert.rejects(save({ stop: fail }), unstopped);
  assert.throws(() => task.status(scope), closed);
});

for (const step of ["snapshot", "stop"]) {
  test(`a lease lost during ${step} discards the profile`, async (t) => {
    const { task, next, save, steps, guest } = await idleTask(t);
    task.complete(scope, next, ended);
    const entered = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const saving = save({
      async [step]() {
        steps.push(step);
        entered.resolve();
        await finish.promise;
        return "saved-handle";
      },
    });
    saving.catch(() => {});
    await entered.promise;
    guest.lease.abort();
    await turn();
    // Access ends before the slow guest answers. It is stopped only once.
    assert.throws(() => task.status(scope), closed);
    finish.resolve();
    await assert.rejects(saving, unsaved);
    assert.deepEqual(steps, ["snapshot", "stop"]);
  });
}

test("an idle stop without a lease never asks Chrome to close", async (t) => {
  const { task, next, save, steps, guest } = await idleTask(t);
  task.complete(scope, next, ended);
  guest.lease.abort();
  await assert.rejects(save(), unsaved);
  assert.deepEqual(steps, ["stop"]);
  assert.equal(guest.written.length, 0);
  assert.throws(() => task.status(scope), closed);
});

test("no profile is published once the lease has ended", async (t) => {
  // End the lease a few microtasks after the guest stops, on either side of
  // the publication.
  for (const delay of [0, 1, 2, 3, 4, 5, 6]) {
    // eslint-disable-next-line no-await-in-loop
    await t.test(`${delay} microtasks later`, async (each) => {
      const { task, next, save, guest } = await idleTask(each);
      task.complete(scope, next, ended);
      const { saved } = task;
      let published = 0;
      let late = false;
      task.saved = (...values) => {
        late = guest.lease.signal.aborted;
        published += 1;
        return saved(...values);
      };
      const revoke = async () => {
        // eslint-disable-next-line no-await-in-loop
        for (let step = 0; step < delay; step += 1) await undefined;
        guest.lease.abort();
      };
      const result = await save({
        stop: () => {
          revoke();
          return Promise.resolve();
        },
      }).then(
        () => 1,
        (error) => {
          assert.equal(error.message, unsaved.message);
          return 0;
        },
      );
      assert.equal(late, false);
      assert.equal(published, result);
    });
  }
});

test("a storage failure still stops the guest", async (t) => {
  const { task, next, save, steps } = await idleTask(t);
  task.complete(scope, next, ended);
  const { end } = task;
  task.end = () => {
    throw new Error("synthetic storage");
  };
  await assert.rejects(save({ snapshot: fail }), { message: "Unended temporary task" });
  assert.deepEqual(steps, ["stop"]);
  // Nothing was published. The caller can still end the task.
  assert.equal(task.status(scope).profile.phase, "saving");
  end(scope);
});

test("an idle stop after the deadline stops the guest", async (t) => {
  const { task, next, save, steps, guest, advance } = await idleTask(t);
  task.complete(scope, next, ended);
  advance(24 * 60 * 60 * 1000);
  await assert.rejects(save(), unsaved);
  assert.deepEqual(steps, ["stop"]);
  assert.equal(guest.written.length, 0);
});

test("ending the task during the save wins over the finished snapshot", async (t) => {
  const { task, next, save, steps } = await idleTask(t);
  task.complete(scope, next, ended);
  await assert.rejects(
    save({
      async stop() {
        steps.push("stop");
        task.end(scope);
      },
    }),
    unsaved,
  );
  assert.deepEqual(steps, ["snapshot", "stop"]);
  assert.throws(() => task.status(scope), closed);
});
