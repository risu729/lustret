import assert from "node:assert/strict";
import { setImmediate as turn } from "node:timers/promises";
import { test, type TestContext, vi } from "vitest";
import * as v from "valibot";
import { outputs, parseReply } from "../mcp/tools.ts";
import { ownerBrowsers } from "./browsers.ts";
import { Refusal } from "./refusal.ts";
import { keepScreen } from "./screen.ts";
import { session } from "./session.ts";
import { sqlite } from "./test-storage.ts";
import { taskTables } from "./task-tables.ts";

const minute = 60_000;
const day = 86_400_000;
const page = (id, title = "Synthetic") => ({ id, title });
const outcome = (extra = {}) => ({
  failed: false,
  personNeeded: false,
  text: "done",
  truncated: false,
  screenshots: [],
  tabs: [page(1)],
  ...extra,
});

// What of workerd's sockets a joined screen uses. The last joined page types in
// typing.
const socket = (extra?: object) =>
  Object.assign(new EventTarget(), { accept() {}, close() {}, send() {}, ...extra });
let typing;
const { Response: Reply } = globalThis;
Object.assign(globalThis, {
  WebSocketPair: function pair() {
    typing = socket();
    return [socket(), typing];
  },
  Response: function reply(body: BodyInit, { status }: ResponseInit) {
    return new Reply(body, { status: status === 101 ? 200 : status });
  },
});

const linked = crypto.randomUUID();
const link = { url: "https://files.example.test/a", expires: "2026-12-23T10:00:00.000Z" };

// Without the limit, a test whose steps come in another order would run on until
// its memory is full.
async function eventually(find, limit = performance.now() + 10_000) {
  const found = find();
  if (found) return found;
  assert(performance.now() < limit, `nothing fits ${find}`);
  await turn();
  return eventually(find, limit);
}

type Tool = Parameters<ReturnType<typeof session>["call"]>[0];
type Options = Parameters<typeof session>[0];
type Sending = Parameters<ReturnType<typeof session>["desk"]>[1];
type Page = Parameters<ReturnType<typeof session>["connect"]>[0];
type Question = Parameters<ReturnType<typeof session>["answerPateat"]>[0];
type Pool = ReturnType<typeof ownerBrowsers> & { tasks?: Map<string, World> };
/** What a test does at a step instead, such as fail or wait. */
type Faults = Record<string, any>;
/** One task with a synthetic guest, and what a test sees of it. */
interface World {
  at: number;
  alarm: number | null;
  files: unknown[];
  log: any[];
  lines: any[];
  pending: Promise<unknown>[];
  pool: Pool;
  faults: Faults;
  db: ReturnType<typeof sqlite>;
  screens: number;
  task: ReturnType<typeof session>;
  lease: AbortSignal;
  desk: { passed: any[]; exit: (value?: unknown) => void };
  moving: AbortSignal;
  first: string;
  crash: (value?: unknown) => void;
  reopen: () => void;
  call: (name: string, args?: object) => Promise<any>;
  execute: (operation: string, args?: object) => Promise<any>;
  until: (end: number) => Promise<void>;
  names: () => string[];
  reached: (name: string) => Promise<unknown>;
}
interface Setup extends Faults {
  run?: (input: any, signal: AbortSignal) => unknown;
  profile?: string | null;
  pool?: Pool;
  wait?: (...args: any[]) => Promise<any>;
}

// Only the guest is synthetic. run answers each script. It can wait.
function setup(
  t: TestContext,
  { run = () => outcome(), profile = null, pool, wait = turn, ...faults }: Setup = {},
): World {
  const db = sqlite(t, taskTables);
  const shared: Pool = pool ?? ownerBrowsers(sqlite(t).open(), () => state.at);
  shared.tasks ??= new Map();
  const id = crypto.randomUUID();
  const log = [];
  const pending = [];
  const state = {
    at: 100,
    alarm: null,
    files: [],
    log,
    // What Workers Logs would get.
    lines: [],
    pending,
    pool: shared,
    faults,
    db,
    screens: 0,
  } as World;
  if (profile !== null && !shared.open(profile)) shared.create(profile, "Shop");
  function browser(lease, changed) {
    const exit = Promise.withResolvers<void>();
    const tabs = [page(1)];
    lease.addEventListener("abort", () => exit.resolve(), { once: true });
    const lost = Promise.withResolvers<void>();
    lost.promise.catch(() => {});
    exit.promise.then(() => lost.reject(new Error("synthetic")));
    state.crash = exit.resolve;
    async function desk() {
      state.screens += 1;
      if ((await faults.desk?.()) === null) return null;
      const closing = new AbortController();
      const gone = Promise.withResolvers<void>();
      state.desk = { passed: [], exit: gone.resolve };
      const { passed } = state.desk;
      return {
        closing: closing.signal,
        ended: gone.promise,
        tell: (message) => passed.push(["told", message]),
        async ask(path, { act, headers, method, signal }: Record<string, any> = {}) {
          if (method) {
            passed.push([act, method, path]);
            state.moving = signal;
            await faults.move?.();
            return { status: 200, body: new Blob(["synthetic"]).stream() };
          }
          assert.equal(headers.Upgrade, "websocket");
          return {
            status: 101,
            webSocket: socket({ send: (message) => passed.push([act, message]) }),
          };
        },
        async end() {
          log.push("end desk");
          await faults.endDesk?.();
          closing.abort();
        },
      };
    }
    const screen = keepScreen({ open: desk, changed, waitUntil: () => {} });
    screen.ready();
    return {
      ended: exit.promise,
      hold: () => log.push("hold"),
      report: async () => faults.report?.(),
      keep: async () => faults.keep?.(),
      run(input, signal) {
        log.push(["run", input]);
        return Promise.race([lost.promise, Promise.try(() => run(input, signal))]);
      },
      clear(domain) {
        log.push(["clear", domain]);
        return Promise.race([lost.promise, Promise.try(() => faults.clear(domain))]);
      },
      async quiet() {
        log.push("quiet");
        await faults.quiet?.();
        return tabs;
      },
      async open(url) {
        log.push(["open", url]);
        tabs.push(page(5));
        await faults.open?.();
      },
      lastPage: async () => (await faults.lastPage?.()) ?? null,
      screen,
      async close() {
        log.push("close");
        exit.resolve();
        await faults.close?.();
      },
    };
  }
  const files = {
    list: () => state.files,
    upload: async ({ name }) =>
      faults.full ? null : { path: `/files/in/${linked}/${name}`, ...link },
    download: async (file) => (file === linked ? { name: "a", bytes: 1, ...link } : null),
    async clear() {
      log.push("clear files");
      return faults.clearFiles?.() ?? true;
    },
  };
  const guest = {
    async start({ launch, lease, begin, changed }) {
      log.push(["start", launch]);
      state.lease = lease;
      await faults.prepare?.();
      await begin(launch.snapshot === "outdated");
      await faults.start?.(lease);
      return browser(lease, changed);
    },
    async snapshot() {
      log.push("snapshot");
      return faults.snapshot ? faults.snapshot() : "private-handle";
    },
    async stop() {
      log.push("stop");
      await faults.stop?.();
    },
  };
  function stored() {
    const opened = db.open();
    return {
      ...opened,
      sync: async () => faults.sync?.(),
      deleteAll: () => (faults.deleteAll ?? opened.deleteAll)(),
    };
  }
  // A new instance over the same storage, as after a deployment.
  state.reopen = () => {
    state.task = session({
      task: id,
      storage: stored(),
      guest: guest as unknown as Options["guest"],
      files: files as unknown as Options["files"],
      browsers: {
        take: async (...args) => {
          await faults.take?.();
          return shared.take(...args);
        },
        release: async (...args) => shared.release(...args),
        use: async (...args) => shared.use(...args),
        usage: async (task) => faults.usage?.() ?? shared.tasks.get(task).task.usage(),
        giveWay: async (task) => shared.tasks.get(task).task.giveWay(),
        tell: async (...args) => {
          await faults.tell?.();
          shared.tell(...args);
        },
      },
      setAlarm: (at) => {
        state.alarm = at;
      },
      waitUntil: (work) => pending.push(work),
      log: (message, { error, ...more }: Record<string, any> = {}) =>
        state.lines.push([message, more, ...(error ? [error.message ?? "failure"] : [])]),
      clock: () => state.at,
      wait,
    });
  };
  // Every reply must fit the contract with the public side.
  state.call = async (name, args = {}) => {
    const { task: _task, ...rest } = args as Record<string, unknown>;
    return parseReply(name as Tool, await state.task.call(name as Tool, rest as never));
  };
  state.execute = (operation, args = {}) =>
    state.call("execute", { operation, script: "1", ...args });
  // Advance to each alarm in turn, as the platform does.
  state.until = async (end) => {
    const due = state.alarm !== null && state.alarm <= end;
    state.at = Math.max(state.at, due ? state.alarm : end);
    if (!due) return;
    state.alarm = null;
    await state.task.alarm();
    // A save runs on after its alarm.
    await turn();
    await state.until(end);
  };
  state.names = () => log.map((entry) => (Array.isArray(entry) ? entry[0] : entry));
  state.reached = (name) => eventually(() => state.names().includes(name));
  state.reopen();
  shared.tasks.set(id, state);
  const opened = state.task.open(profile);
  // The Worker adds the network.
  v.parse(outputs.open_session, { ...opened, network: "default" });
  state.first = opened.next;
  return state;
}

const unused = { used: false, snapshot: null, scripts: { number: 0, time: 0 } };
// Take every browser that is left.
function occupy({ pool }) {
  const runs = [];
  for (;;) {
    const run = crypto.randomUUID();
    if (pool.take(run, null).refused) return runs;
    runs.push(run);
  }
}
const vacate = ({ pool }, runs) => runs.forEach((run) => pool.release(run, unused));
function free(state) {
  const runs = occupy(state);
  vacate(state, runs);
  return runs.length === 5;
}

// Resolve to the value once the signal is aborted.
const aborted = (signal: AbortSignal, value?: unknown) =>
  new Promise((resolve) => {
    signal.addEventListener("abort", () => resolve(value), { once: true });
  });
const never = () => new Promise(() => {});
const failed = () => Promise.reject(new Error("synthetic"));

function gate() {
  const { promise, resolve } = Promise.withResolvers<any>();
  return { promise, resolve: resolve as (value?: unknown) => void };
}

test("opening starts nothing and the first script starts one browser", async (t) => {
  const state = setup(t);
  const { task, call, first, log } = state;
  assert.throws(() => task.open(null));
  const before = await call("status");
  assert.equal(before.browser, "not_started");
  assert.equal(before.next, first);
  assert.deepEqual([log.length, state.alarm], [0, 100 + 2 * day]);

  const reply = await state.execute(first, { script: "one" });
  assert.deepEqual(reply.operation, {
    id: first,
    phase: "completed",
    failed: false,
    personNeeded: false,
  });
  assert.equal(reply.result.text, "done");
  const second = await state.execute(reply.next, { script: "two", tab: reply.tabs[0].tab });
  assert.equal(second.tabs[0].tab, reply.tabs[0].tab);
  assert.deepEqual(log, [
    ["start", { kind: "fresh" }],
    ["run", { script: "one", tab: null, last: [] }],
    ["run", { script: "two", tab: 1, last: [] }],
  ]);
  assert.equal((await call("status")).browser, "running");

  // A lost reply is read again without running anything.
  const replay = await state.execute(first, { script: "one" });
  assert.deepEqual([replay.operation.phase, replay.result], ["completed", null]);
  assert.deepEqual(await state.execute(first, { script: "other" }), { refused: "stale_operation" });
  assert.equal(log.length, 3);
});

test("the log tells how a browser and its operations went, and nothing else", async (t) => {
  const state = setup(t, {
    run({ script }) {
      state.at += 7;
      const tabs = [page(1, "secret title")];
      return outcome({ failed: script === "secret 2", text: "secret text", tabs });
    },
  });
  const { first, lines } = state;
  const { next } = await state.execute(first, { script: "secret 1" });
  const { next: third } = await state.execute(next, { script: "secret 2" });
  const ended = { kind: "execute", ms: 7, phase: "completed", failed: false, personNeeded: false };
  assert.deepEqual(lines, [
    ["browser started", { kind: "fresh", emptied: false, ms: 0 }],
    ["operation ended", { operation: first, ...ended }],
    ["operation ended", { operation: next, ...ended, failed: true }],
  ]);

  lines.length = 0;
  state.crash();
  await Promise.all(state.pending);
  assert.deepEqual(lines, [["browser ended by itself", {}, "failure"]]);
  assert.deepEqual(await state.execute(third), { refused: "no_task" });
});

test("the log has the reason of every failure that a reply leaves out: a start", async (t) => {
  const { first, execute, lines } = setup(t, { start: failed });
  assert.deepEqual(await execute(first), { refused: "no_task" });
  const operation = { operation: first, kind: "execute", ms: 0 };
  assert.deepEqual(lines, [["browser not started", operation, "synthetic"]]);
});

test("the log has the reason of every failure that a reply leaves out: a script", async (t) => {
  const { first, execute, lines } = setup(t, { run: failed });
  assert.deepEqual(await execute(first), { refused: "no_task" });
  const operation = { operation: first, kind: "execute", ms: 0 };
  assert.deepEqual(lines.at(-1), ["operation lost", operation, "synthetic"]);
});

test("the log has the reason of every failure that a reply leaves out: a script that never stops", async (t) => {
  const state = setup(t, { run: never });
  const running = state.execute(state.first);
  await state.reached("run");
  await state.until(state.at + 15 * minute);
  assert.deepEqual(await running, { refused: "no_task" });
  const messages = state.lines.map((line) => line.toSpliced(1, 1));
  const given = ["operation given up", "failure"];
  assert.deepEqual(messages, [["browser started"], given, ["operation lost"]]);
});

test("the log has the reason of every failure that a reply leaves out: a save and a stop", async (t) => {
  const state = setup(t, { snapshot: failed });
  await state.execute(state.first);
  state.faults.stop = failed;
  await state.until(state.at + 3 * minute);
  await Promise.all(state.pending);
  const found = state.lines.filter(([, , error]) => error).map(([message]) => message);
  assert.deepEqual(new Set(found), new Set(["browser not saved", "browser not stopped"]));
});

test("the log has the reason of every failure that a reply leaves out: a new instance", async (t) => {
  const state = setup(t);
  await state.execute(state.first);
  state.lines.length = 0;
  state.reopen();
  assert.deepEqual(state.lines, [["browser left by an earlier instance", {}, "failure"]]);
});

test("a result waits for a caller that has given up until the next operation", async (t) => {
  const held = gate();
  const state = setup(t, { run: () => held.promise });
  const { first, call } = state;
  const running = state.execute(first);
  await state.reached("run");
  assert.equal((await call("status", { operation: first })).result, null);
  held.resolve(outcome({ text: "late" }));
  const { result, next } = await running;
  assert.equal(result.text, "late");
  assert.deepEqual((await call("status", { operation: first })).result, result);
  assert(!("result" in (await call("status"))));
  assert.deepEqual((await state.execute(first)).result, result);
  await state.execute(next);
  assert.equal((await call("status", { operation: first })).result, null);
  assert.deepEqual((await call("status", { operation: next })).result, result);
});

test("a task that was never opened refuses every call", async (t) => {
  const state = setup(t);
  const empty = session({
    storage: sqlite(t, taskTables).open(),
    guest: {},
    browsers: {},
    setAlarm: assert.fail,
    waitUntil: assert.fail,
  } as unknown as Options);
  const args = { operation: state.first, script: "1" };
  const names = ["execute", "status", "cancel", "clear_site_data", "close_session"] as const;
  const replies = await Promise.all(names.map((name) => empty.call(name, args as never)));
  assert.deepEqual(
    replies,
    names.map(() => ({ refused: "no_task" })),
  );
  await empty.alarm();
});

test("a script reaches the browser only after its record is safe", async (t) => {
  const held = gate();
  // The first one records that Chrome starts.
  let records = 0;
  const state = setup(t, { sync: () => (records += 1) > 1 && held.promise });
  const running = state.execute(state.first);
  await state.reached("start");
  await turn();
  assert.equal((await state.call("status")).operation.phase, "dispatched");
  assert(!state.names().includes("run"));
  held.resolve();
  assert.equal((await running).operation.phase, "completed");
});

test("an operation outlives its call and blocks another one", async (t) => {
  const held = gate();
  const state = setup(t, { run: () => held.promise });
  const running = state.execute(state.first);
  await state.reached("run");
  // The same call twice, for example after a lost connection.
  const twice = await state.execute(state.first);
  assert.deepEqual([twice.operation.id, twice.result], [state.first, null]);
  const status = await state.call("status");
  assert.deepEqual([status.operation.phase, status.next], ["dispatched", null]);
  assert.deepEqual(await state.execute(crypto.randomUUID()), { refused: "busy" });
  assert(state.pending.length > 0);
  held.resolve(outcome({ failed: true, personNeeded: true }));
  const { operation } = await running;
  assert.deepEqual([operation.failed, operation.personNeeded], [true, true]);
  assert.deepEqual((await state.call("status")).operation, operation);
  assert.deepEqual(state.names(), ["start", "run"]);
});

test("status waits for the end of a running script", async (t) => {
  const held = gate();
  const waits = [];
  const wait = (time) => {
    waits.push(time);
    return never();
  };
  const state = setup(t, { run: () => held.promise, wait });
  const running = state.execute(state.first);
  await state.reached("run");
  const asked = [state.call("status"), state.call("status", { operation: state.first })];
  // Only the running operation is worth a wait.
  const other = await state.call("status", { operation: crypto.randomUUID() });
  assert.deepEqual(other, { refused: "no_operation" });
  assert.equal(await Promise.race([...asked, turn().then(() => "waiting")]), "waiting");
  // The public side gives up after 45 seconds.
  assert.deepEqual(waits, [40_000, 40_000]);
  held.resolve(outcome());
  const { next, result } = await running;
  const [last, named] = await Promise.all(asked);
  for (const { operation, next: following } of [last, named])
    assert.deepEqual([operation.phase, following], ["completed", next]);
  assert.deepEqual(named.result, result);
});

test("status waits for a site reset but not for a takeover", async (t) => {
  const cleared = gate();
  const state = setup(t, { clear: () => cleared.promise, wait: never });
  const site = { site: "example.com", confirm: "example.com" };
  const running = state.call("clear_site_data", { operation: state.first, ...site });
  await state.reached("clear");
  const asked = state.call("status");
  assert.equal(await Promise.race([asked, turn().then(() => "waiting")]), "waiting");
  cleared.resolve({ cleared: true, tabs: [] });
  await running;
  assert.equal((await asked).operation.phase, "completed");

  const taken = await takeOver(t, { wait: never });
  const during = await taken.state.call("status");
  assert.deepEqual([during.operation.phase, during.next], ["dispatched", null]);
});

test("status answers while a script goes on, and when its browser is lost", async (t) => {
  const late = gate();
  const state = setup(t, { run: never, wait: () => late.promise });
  const running = state.execute(state.first);
  await state.reached("run");
  const slow = state.call("status");
  late.resolve();
  const { operation, next } = await slow;
  assert.deepEqual([operation.phase, next], ["dispatched", null]);

  const lost = setup(t, { run: never, wait: never });
  void lost.execute(lost.first);
  await lost.reached("run");
  const asked = lost.call("status");
  lost.crash();
  assert.deepEqual(await asked, { refused: "no_task" });
  state.crash();
  await running;
});

test("tab handles belong to one browser", async (t) => {
  const replies = [
    outcome({ tabs: [page(7), page(8)] }),
    outcome({ tabs: [page(8, "Renamed"), page(9)] }),
    outcome({ tabs: [page(8)] }),
  ];
  const state = setup(t, { run: () => replies.shift() });
  const one = await state.execute(state.first);
  const [seven, eight] = one.tabs;
  const two = await state.execute(one.next);
  assert.deepEqual(two.tabs[0], { tab: eight.tab, title: "Renamed" });
  assert.deepEqual(await state.execute(two.next, { tab: seven.tab }), { refused: "no_tab" });
  await state.until(state.at + 4 * minute);
  // The restored browser uses number 8 again.
  assert.deepEqual(await state.execute(two.next, { tab: eight.tab }), { refused: "no_tab" });
  const three = await state.execute(two.next);
  assert.notEqual(three.tabs[0].tab, eight.tab);
});

test("a script without a tab gets the tabs of the last one", async (t) => {
  const ran = [];
  const next = [];
  const state = setup(t, {
    run({ script, tab, last }) {
      ran.push([script, tab, last]);
      return outcome({ tabs: [page(1), page(2), page(3)], used: next.shift() });
    },
    clear: () => ({ cleared: true, tabs: [page(1), page(2), page(3)] }),
  });
  let operation = state.first;
  async function execute(script: string, used: number[], args?: object) {
    next.push(used);
    const reply = await state.execute(operation, { script, ...args });
    operation = reply.next;
    return reply.tabs;
  }
  const [{ tab }] = await execute("first", [1]);
  await execute("again", [1]);
  await execute("another", [3], { tab: "new" });
  await execute("asks for a person", [2, 3]);
  const cleared = await state.call("clear_site_data", {
    operation,
    site: "a.example",
    confirm: "a.example",
  });
  operation = cleared.next;
  await execute("on", [2]);
  await execute("back", [1], { tab });
  await execute("there", [1]);
  // The next browser can use the same number for another tab.
  await state.until(state.at + 4 * minute);
  await execute("restarted", [1]);
  assert.deepEqual(ran, [
    ["first", null, []],
    ["again", null, [1]],
    ["another", null, []],
    ["asks for a person", null, [3]],
    ["on", null, [2, 3]],
    ["back", 1, []],
    ["there", null, [1]],
    ["restarted", null, []],
  ]);
});

const [job, home] = [crypto.randomUUID(), crypto.randomUUID()];
const choice = {
  site: "login.example",
  state: "choose_account",
  accounts: [
    { id: job, name: "Work", username: "a@login.example" },
    { id: home, name: "Home", username: null },
  ],
};
const notice = (tab: unknown, named: unknown[] = [], extra = {}) =>
  ({ op: "notice", tab, named, notice: { ...choice, ...extra } }) as Question;
const told = (tab: unknown, extra: object, named: unknown[] = []) =>
  ({ op: "notice", tab, named, notice: { site: choice.site, ...extra } }) as Question;
const none = { op: "notice", tab: 7, notice: null } as Question;

test("the agent learns why a sign-in waits and names an account", async (t) => {
  const state = setup(t, { run: () => outcome({ tabs: [page(7), page(8)] }) });
  const tell = (body) => assert.deepEqual(state.task.answerPateat(body as Question), {});
  const shown = async () => (await state.call("status")).tabs.map(({ signIn }) => signIn ?? null);
  const accounts = () => state.task.answerPateat({ op: "accounts" }).accounts;
  assert.deepEqual(accounts(), []);
  const one = await state.execute(state.first);
  assert.equal("signIn" in one.tabs[0], false);
  tell(notice(8, [], { more: 3 }));
  assert.deepEqual(await shown(), [null, { ...choice, more: 3 }]);

  // The old question disappears at once, before Pateat has reacted.
  const two = await state.execute(one.next, { tab: one.tabs[1].tab, accounts: [job, home, job] });
  assert.deepEqual(two.tabs, one.tabs);
  assert.deepEqual(accounts(), [job, home].toSorted());
  // One that was still on its way changes nothing. The order says nothing.
  tell(notice(8));
  assert.deepEqual(await shown(), [null, null]);
  tell(notice(8, [home, job]));
  // Pateat up to 0.5.0 sends the empty list for these three.
  tell(notice(7, [job, home], { state: "rejected", accounts: [] }));
  assert.deepEqual((await shown())[0], { site: choice.site, state: "rejected" });
  tell(notice(7, [job, home], { state: "stopped", accounts: [] }));
  assert.deepEqual((await shown())[0], { site: choice.site, state: "stopped" });
  tell(notice(7, [job, home], { state: "paused", accounts: [] }));
  const paused = { site: choice.site, state: "paused" };
  assert.deepEqual(await shown(), [paused, choice]);
  tell({ ...none, tab: 8 });
  assert.equal((await shown())[1], null);

  // A change for one tab leaves what another one still waits for.
  const other = { accounts: [{ id: crypto.randomUUID(), name: "Other", username: null }] };
  tell(notice(8, [job, home], other));
  const again = await state.execute(two.next, { accounts: [job] });
  assert.deepEqual(await shown(), [paused, { ...choice, ...other }]);
  tell(notice(8, [job], { ...other, state: "unknown_account" }));
  assert.equal((await shown())[1].state, "unknown_account");
  const back = await state.execute(again.next, { accounts: [job, home] });
  assert.equal((await shown())[1], null);

  // Names stay for the task. A new browser uses the same numbers for other tabs.
  tell(notice(8, [job, home]));
  await state.until(state.at + 4 * minute);
  const three = await state.execute(back.next);
  assert.deepEqual(await shown(), [null, null]);
  assert.equal(accounts().length, 2);
  await state.execute(three.next, { accounts: [] });
  assert.deepEqual(accounts(), []);
});

test("the agent learns that a sign-in runs, failed or did not start", async (t) => {
  const state = setup(t, { run: () => outcome({ tabs: [page(7), page(8)] }) });
  const tell = (body) => assert.deepEqual(state.task.answerPateat(body as Question), {});
  const shown = async () => (await state.call("status")).tabs.map(({ signIn }) => signIn ?? null);
  const { next } = await state.execute(state.first, { keepOpenMinutes: 30 });
  tell(told(7, { state: "running" }));
  const ended = { state: "failed", reason: "retry-limit" };
  tell(told(8, ended));
  assert.deepEqual(await shown(), [
    { site: choice.site, state: "running" },
    { site: choice.site, ...ended },
  ]);
  // Naming an account does not hide it.
  await state.execute(next, { accounts: [job], keepOpenMinutes: 30 });
  assert.deepEqual((await shown())[1], { site: choice.site, ...ended });
  // Pateat can stop without a word. The same login told again gets no more time.
  await state.until(state.at + 14 * minute);
  tell(told(7, { state: "running" }));
  assert.equal((await shown())[0].state, "running");
  await state.until(state.at + minute);
  assert.deepEqual(await shown(), [null, { site: choice.site, ...ended }]);
  tell(told(7, { state: "running" }));
  assert.equal((await shown())[0].state, "running");
  // What cannot be read replaces it all the same.
  assert.equal(state.task.answerPateat(told(7, { state: "failed", reason: "A text" })), null);
  assert.equal((await shown())[0], null);
  // A login that waits for a person has no such limit.
  const person = { state: "running", reason: "captcha" };
  tell(told(7, person));
  await state.until(state.at + 14 * minute);
  assert.deepEqual((await shown())[0], { site: choice.site, ...person });
  tell(told(8, { state: "not_started", reason: "password-empty:no-passkey" }));
  assert.equal((await shown())[1].reason, "password-empty:no-passkey");
  tell(none);
  assert.equal((await shown())[0], null);
});

test("the agent learns that a sign-in worked until its next operation", async (t) => {
  let opensLogin = false;
  const state = setup(t, {
    run: () => {
      if (opensLogin) tell(told(8, worked));
      return outcome({ tabs: [page(7), page(8)] });
    },
  });
  const worked = { site: choice.site, state: "signed_in", item: choice.accounts[0] };
  const tell = (body) => assert.deepEqual(state.task.answerPateat(body as Question), {});
  const shown = async () => (await state.call("status")).tabs.map(({ signIn }) => signIn ?? null);
  const one = await state.execute(state.first);
  tell(told(7, { state: "running" }));
  tell(told(7, worked));
  assert.deepEqual(await shown(), [worked, null]);
  // The tab goes on to its next page. Neither that nor a call that does nothing ends it.
  tell(none);
  await state.execute(state.first);
  assert.ok("refused" in (await state.execute(crypto.randomUUID())));
  assert.deepEqual(await shown(), [worked, null]);
  // Pateat takes it back.
  tell(told(7, { state: "failed", reason: "sign-in-shown" }));
  assert.equal((await shown())[0].state, "failed");
  tell(none);
  assert.deepEqual(await shown(), [null, null]);

  const nameless = { ...worked, item: { ...worked.item, username: null } };
  tell(told(7, nameless));
  tell(told(8, { state: "failed", reason: "retry-limit" }));
  assert.deepEqual((await shown())[0], nameless);
  // The next operation removes only the success.
  const two = await state.execute(one.next);
  assert.deepEqual(
    two.tabs.map(({ signIn }) => signIn?.state),
    [undefined, "failed"],
  );
  // A script that opens the login page itself gets the success in its own reply.
  opensLogin = true;
  const three = await state.execute(two.next);
  assert.deepEqual(three.tabs[1].signIn, worked);
  // It does not keep the browser open.
  await state.until(state.at + 3 * minute);
  assert.equal((await state.call("status")).browser, "stopped");
});

test("notices do not put off the limit of a script that hangs", async (t) => {
  const state = setup(t, { run: () => new Promise(() => {}) });
  void state.execute(state.first).catch(() => {});
  await state.reached("run");
  for (let notices = 0; notices < 30; notices += 1) {
    state.task.answerPateat(told(7, { state: "running" }));
    // oxlint-disable-next-line no-await-in-loop -- one notice after the other
    await state.until(state.at + minute / 2);
  }
  assert.ok(state.names().includes("stop"));
});

test("a login that runs keeps the browser open until its end was seen", async (t) => {
  const state = setup(t, { run: () => outcome({ tabs: [page(7)] }) });
  const browser = async () => (await state.call("status")).browser;
  const { next } = await state.execute(state.first);
  state.task.answerPateat(told(7, { state: "running" }));
  await state.until(state.at + 8 * minute);
  assert.equal(await browser(), "running");
  assert.deepEqual(state.task.usage(), { use: "running", freeAt: null });
  state.task.answerPateat(none);
  await state.until(state.at + 2 * minute);
  assert.equal(await browser(), "running");
  await state.until(state.at + 2 * minute);
  assert.equal(await browser(), "stopped");
  // Not for good, nor for a login that waits for a person.
  const two = await state.execute(next);
  state.task.answerPateat(told(7, { state: "running" }));
  await state.until(state.at + 14 * minute);
  assert.equal(await browser(), "running");
  await state.until(state.at + 5 * minute);
  assert.equal(await browser(), "stopped");
  await state.execute(two.next);
  state.task.answerPateat(told(7, { state: "running", reason: "captcha" }));
  await state.until(state.at + 4 * minute);
  assert.equal(await browser(), "stopped");
});

test("the owner's pages know when a browser that waits stops", async (t) => {
  const person = () => outcome({ personNeeded: true, message: "Solve it", tabs: [page(7)] });
  const held = gate();
  const runs = [person, () => held.promise];
  const state = setup(t, { run: () => runs.shift()() });
  const screen = visit(state);
  // The page and the list say the same.
  async function ends() {
    await turn();
    assert.equal(state.pool.overview().tasks[0].until, screen.now().until);
    return screen.now().until;
  }
  const { next } = await state.execute(state.first);
  const began = state.at;
  assert.equal(await ends(), began + 10 * minute);
  // A login of Pateat puts it off for as long as it runs.
  state.task.answerPateat(told(7, { state: "running" }));
  assert.equal(await ends(), null);
  await state.until(began + 9 * minute);
  state.task.answerPateat(none);
  assert.equal(await ends(), began + 12 * minute);
  const script = state.execute(next, { keepOpenMinutes: 30 });
  await eventually(() => runs.length === 0);
  assert.equal(await ends(), null);
  held.resolve(outcome());
  await script;
  const last = state.at;
  assert.equal(await ends(), last + 30 * minute);
  await state.until(last + 30 * minute - 1);
  assert.equal(screen.now().browser, "running");
  await state.until(last + 30 * minute);
  await turn();
  assert.deepEqual([screen.now().browser, screen.now().until], ["stopped", null]);
});

test("the owner's page shows how sign-ins ended", async (t) => {
  const state = setup(t, { run: () => outcome({ tabs: [page(7), page(8), page(9)] }) });
  await state.execute(state.first);
  const sent = [];
  state.task.connect({ send: (text) => sent.push(JSON.parse(text).signIns), close() {} });
  await turn();
  assert.deepEqual(sent, [undefined]);
  const [mine, other] = choice.accounts;
  state.task.answerPateat(notice(7, [], { accounts: [{ ...mine, default: true }, other] }));
  assert.equal((await state.call("status")).tabs[0].signIn.accounts[0].default, true);
  state.task.answerPateat(told(8, { state: "failed", reason: "retry-limit" }));
  state.task.answerPateat(told(9, { state: "running" }));
  await turn();
  // Without the names of the accounts.
  assert.deepEqual(sent.at(-1), [
    { site: choice.site, state: "choose_account", reason: null },
    { site: choice.site, state: "failed", reason: "retry-limit" },
  ]);
  state.task.answerPateat(told(9, { state: "signed_in", item: mine }));
  await turn();
  assert.deepEqual(sent.at(-1).at(-1), { site: choice.site, state: "signed_in", reason: null });
});

test("a refused or repeated call names no account", async (t) => {
  const state = setup(t);
  const accounts = () => state.task.answerPateat({ op: "accounts" }).accounts;
  assert.deepEqual(await state.execute(crypto.randomUUID(), { accounts: [job] }), {
    refused: "stale_operation",
  });
  assert.deepEqual(accounts(), []);
  const { next } = await state.execute(state.first, { accounts: [job] });
  await state.execute(next, { accounts: [home] });
  // The same script with another account is another operation.
  assert.deepEqual(await state.execute(next, { accounts: [job] }), { refused: "stale_operation" });
  assert.deepEqual(await state.execute(next), { refused: "stale_operation" });
  assert.equal((await state.execute(next, { accounts: [home] })).operation.phase, "completed");
  assert.deepEqual(accounts(), [home]);
});

test("a notice that Pateat would not send is refused", async (t) => {
  const state = setup(t);
  await state.execute(state.first);
  const refused = [
    { op: "accounts", extra: 1 },
    { op: "notice", tab: 1 },
    { op: "notice", tab: "1", notice: null },
    notice(-1),
    notice(1, ["not an ID"]),
    notice(1, [], { site: "" }),
    notice(1, [], { state: "signed_in" }),
    told(1, { state: "signed_in" }),
    told(1, { state: "signed_in", item: { id: job, name: "Work" } }),
    told(1, { state: "signed_in", item: choice.accounts[0], reason: "retry-limit" }),
    notice(1, [], { accounts: Array.from({ length: 21 }, () => choice.accounts[0]) }),
    notice(1, [], { more: -1 }),
    notice(1, [], { note: "synthetic" }),
    notice(1, [], { state: "failed", reason: "timeout" }),
    told(1, { state: "choose_account" }),
    told(1, { state: "failed" }),
    told(1, { state: "not_started", reason: "Text of a page" }),
    told(1, { state: "running", reason: "Text of a page" }),
  ];
  for (const body of refused) assert.equal(state.task.answerPateat(body as Question), null);
  const name = `${"a".repeat(127)}😀`;
  state.task.answerPateat(notice(1, [], { accounts: [{ id: job, name, username: name }] }));
  const [{ signIn }] = (await state.call("status")).tabs;
  assert.equal(signIn.accounts[0].name, `${"a".repeat(127)}\ufffd`);
  // Tabs that are gone cannot pile up.
  for (let id = 2; id < 102; id += 1) state.task.answerPateat(notice(id));
  assert.equal("signIn" in (await state.call("status")).tabs[0], false);
  await state.call("close_session");
  await state.until(state.at + 3 * day);
  assert.equal(state.task.answerPateat({ op: "accounts" }), null);
});

test("three minutes without use save the profile for the same task", async (t) => {
  const state = setup(t);
  const { next } = await state.execute(state.first);
  await state.until(100 + 3 * minute - 1);
  assert.equal((await state.call("status")).browser, "running");
  assert.equal(state.names().filter((name) => name === "hold").length, 2);
  await state.until(100 + 3 * minute);
  const idle = await state.call("status");
  assert.deepEqual([idle.browser, idle.next, idle.tabs], ["stopped", next, []]);
  assert.deepEqual(state.names().slice(-4), ["close", "snapshot", "stop", "stop"]);
  const runs = occupy(state);
  assert.equal(runs.length, 5);

  // Another five browsers run now. A refusal keeps the saved profile.
  assert.deepEqual(await state.execute(next), { refused: "too_many_browsers" });
  vacate(state, runs);
  // A refused operation gives the slot back at once.
  assert.deepEqual(await state.execute(next, { repeats: state.first }), {
    refused: "nothing_to_repeat",
  });
  assert(free(state));
  state.reopen();
  const resumed = await state.execute(next);
  assert.equal(resumed.operation.phase, "completed");
  assert.deepEqual(state.log.at(-2), ["start", { kind: "restore", snapshot: "private-handle" }]);
});

test("a call can keep the browser open for longer", async (t) => {
  const state = setup(t);
  const { next } = await state.execute(state.first, { keepOpenMinutes: 30 });
  await state.until(100 + 30 * minute - 1);
  assert(!state.names().includes("close"));
  await state.execute(next);
  // The next call without it returns to three minutes.
  await state.until(state.at + 3 * minute);
  assert(state.names().includes("close"));
});

test("a saved profile ends 24 hours after the last script", async (t) => {
  const state = setup(t);
  const { next } = await state.execute(state.first);
  await state.until(100 + day);
  assert.deepEqual(await state.execute(next), { refused: "no_task" });
  assert.equal(state.names().filter((name) => name === "start").length, 1);
});

test("replies list the files of the task", async (t) => {
  const file = { file: crypto.randomUUID(), name: "receipt.pdf", bytes: 9 };
  const state = setup(t, {
    run: () => {
      state.files = [file];
      return outcome();
    },
    report: () => {
      state.files = [{ ...file, bytes: 10 }];
    },
  });
  assert.deepEqual((await state.call("status")).files, []);
  const ran = await state.execute(state.first);
  assert.deepEqual(ran.files, [file]);
  assert.deepEqual((await state.execute(state.first)).files, [file]);
  // A slow download can end after its script.
  assert.deepEqual((await state.call("status")).files, [{ ...file, bytes: 10 }]);
});

const cleaned = ({ log }) => log.includes("clear files");

test("a link needs a task, and a download also works after its end", async (t) => {
  const state = setup(t);
  const upload = { name: "a.txt", bytes: 1 };
  assert.equal((await state.call("create_upload", upload)).path, `/files/in/${linked}/a.txt`);
  assert.deepEqual(state.names(), []);
  const names = [".", "..", "a\ud800", "結".repeat(86)];
  const refused = names.map((name) => state.call("create_upload", { ...upload, name }));
  assert.deepEqual(
    await Promise.all(refused),
    names.map(() => ({ refused: "bad_name" })),
  );
  state.faults.full = true;
  assert.deepEqual(await state.call("create_upload", upload), { refused: "no_space" });
  await state.call("close_session");
  assert.deepEqual(await state.call("create_upload", upload), { refused: "no_task" });
  assert.equal((await state.call("create_download", { file: linked })).name, "a");
  const file = crypto.randomUUID();
  assert.deepEqual(await state.call("create_download", { file }), { refused: "no_file" });
  await state.until(100 + day);
  assert.deepEqual(await state.call("create_download", { file: linked }), { refused: "no_task" });
});

test("files and records go a day after the end of the task", async (t) => {
  const idle = setup(t);
  await idle.execute(idle.first);
  // This task could go on for a day after its last script.
  await idle.until(100 + 2 * day);
  assert(!cleaned(idle));
  await idle.until(100 + 2 * day + 3 * minute);
  assert(cleaned(idle));

  let rest = 1;
  const closed = setup(t, { clearFiles: () => (rest -= 1) < 0 });
  await closed.execute(closed.first);
  assert.deepEqual(await closed.call("close_session"), { closed: true });
  await closed.until(99 + day);
  assert(!cleaned(closed));
  // The bucket needs a second round.
  await closed.until(100 + day);
  assert.equal(closed.db.read("SELECT * FROM session").length, 1);
  await closed.until(100 + day + minute);
  assert.deepEqual(closed.db.read("SELECT name FROM sqlite_schema WHERE type = 'table'"), []);
  assert.deepEqual(await closed.call("status"), { refused: "no_task" });
  await closed.task.alarm();
  closed.reopen();
  assert.deepEqual(await closed.call("status"), { refused: "no_task" });

  const opened = setup(t);
  await opened.until(100 + 2 * day);
  assert(cleaned(opened));
});

test("a task about to be cleaned up waits for a new upload", async (t) => {
  const upload = { name: "a.txt", bytes: 1 };
  let during = null;
  const state = setup(t, { clearFiles: () => during?.() ?? true });
  await state.until(99 + 2 * day);
  await state.call("create_upload", upload);
  await state.until(98 + 2 * day + 60 * minute);
  assert(!cleaned(state));
  // The same while the files are being deleted.
  during = async () => {
    during = null;
    await state.call("create_upload", upload);
    return true;
  };
  await state.until(98 + 2 * day + 119 * minute);
  assert.equal(during, null);
  assert.equal((await state.call("status")).browser, "not_started");
  await state.until(100 + 2 * day + 121 * minute);
  assert.deepEqual(await state.call("status"), { refused: "no_task" });
});

test("a failed cleanup is repeated", async (t) => {
  const state = setup(t);
  state.faults.deleteAll = async () => {
    delete state.faults.deleteAll;
    throw new Error("synthetic");
  };
  state.at = 100 + 2 * day;
  await assert.rejects(state.task.alarm(), /synthetic/u);
  await state.task.alarm();
  assert.deepEqual(state.db.read("SELECT name FROM sqlite_schema WHERE type = 'table'"), []);
});

test("a named profile keeps its copy if Chrome never started", async (t) => {
  const pool = ownerBrowsers(sqlite(t).open(), () => 100);
  const first = setup(t, { profile: "shop", pool });
  await first.execute(first.first);
  await first.call("close_session");
  const failing = setup(t, {
    profile: "shop",
    pool,
    prepare: async () => {
      throw new Error("synthetic");
    },
  });
  assert.deepEqual(await failing.execute(failing.first), { refused: "no_task" });
  const next = setup(t, { profile: "shop", pool });
  await next.execute(next.first);
  const { log } = next;
  assert.deepEqual(log[0], ["start", { kind: "restore", snapshot: "private-handle" }]);
});

test("a browser that still runs keeps the files", async (t) => {
  const state = setup(t);
  const { next } = await state.execute(state.first);
  await state.until(100 + 23 * 60 * minute);
  // Restored close to the end of its first day.
  await state.execute(next, { keepOpenMinutes: 30 });
  await state.until(100 + 2 * day + 10 * minute);
  assert(!cleaned(state));
});

test("a call during the save does not reach the browser", async (t) => {
  const held = gate();
  const state = setup(t, { snapshot: () => held.promise });
  const { next } = await state.execute(state.first);
  const saving = state.until(100 + 3 * minute);
  await state.reached("snapshot");
  assert.deepEqual(await state.execute(next), { refused: "saving" });
  assert.equal((await state.call("status")).browser, "stopped");
  held.resolve("private-handle");
  await saving;
  assert.equal((await state.execute(next)).operation.phase, "completed");
});

test("cancel tells a confirmed stop from an uncertain one", async (t) => {
  const state = setup(t, {
    run: (_input, signal) => aborted(signal, { stopped: true, tabs: [page(3)] }),
  });
  const running = state.execute(state.first, { script: "buy" });
  await state.reached("run");
  assert.deepEqual(await state.call("cancel", { operation: crypto.randomUUID() }), {
    refused: "no_operation",
  });
  const cancelled = await state.call("cancel", { operation: state.first });
  assert.equal(cancelled.operation.phase, "unknown");
  assert.equal(cancelled.firstUnknown, state.first);
  const { operation, result, tabs } = await running;
  assert.deepEqual([operation.phase, result], ["unknown", null]);
  // The agent has to look at this tab before it repeats the script.
  assert.deepEqual((await state.call("status")).tabs, tabs);
  assert.equal(tabs.length, 1);
  assert.deepEqual(await state.call("cancel", { operation: state.first }), {
    refused: "not_running",
  });
  assert.deepEqual(await state.execute(cancelled.next, { script: "buy" }), {
    refused: "unknown_outcome",
    operation: state.first,
  });
  assert.equal((await state.call("status")).browser, "running");
});

test("a site is cleared only after its domain was confirmed", async (t) => {
  const replies = [true, false];
  const state = setup(t, {
    clear: () => ({ cleared: replies.shift(), tabs: [page(2, "Other")] }),
  });
  const clear = (operation, args) => state.call("clear_site_data", { operation, ...args });
  const site = "www.shop.例え.jp";
  const asked = await clear(state.first, { site });
  assert.deepEqual(asked, { confirm: "xn--r8jz45g.jp", unicode: "例え.jp" });
  assert.deepEqual(await clear(state.first, { site: "co.jp" }), { refused: "bad_site" });
  assert.deepEqual(await clear(state.first, { site, confirm: site }), { refused: "not_confirmed" });
  assert.deepEqual([state.log.length, (await state.call("status")).next], [0, state.first]);

  const { confirm } = asked;
  const one = await clear(state.first, { site, confirm });
  assert.deepEqual([one.domain, one.operation.failed], [confirm, false]);
  assert.deepEqual(state.log, [
    ["start", { kind: "fresh" }],
    ["clear", confirm],
  ]);
  assert.deepEqual(
    (await state.call("status")).tabs.map(({ title }) => title),
    ["Other"],
  );
  // The same operation is not repeated, but a new one is.
  assert.deepEqual(await clear(state.first, { site, confirm }), { ...one, next: one.next });
  const two = await clear(one.next, { site: confirm, confirm });
  assert.equal(two.operation.failed, true);
  assert.equal(state.names().filter((name) => name === "clear").length, 2);
  assert.deepEqual(await state.execute(state.first), { refused: "stale_operation" });
});

test("a browser lost during a site reset ends the task", async (t) => {
  const state = setup(t, { clear: never });
  const args = { operation: state.first, site: "example.com", confirm: "example.com" };
  const clearing = state.call("clear_site_data", args);
  await state.reached("clear");
  state.crash();
  assert.deepEqual(await clearing, { refused: "no_task" });
  assert(free(state));
});

test("a slow site reset outlives a cancel and keeps the profile", async (t) => {
  const held = gate();
  const state = setup(t, { profile: "shared", clear: () => held.promise });
  const args = { operation: state.first, site: "example.com", confirm: "example.com" };
  const clearing = state.call("clear_site_data", args);
  await state.reached("clear");
  const cancelling = state.call("cancel", { operation: state.first });
  await turn();
  await state.until(state.at + 1.5 * minute - 1);
  held.resolve({ cleared: true, tabs: [] });
  assert.equal((await cancelling).operation.phase, "completed");
  assert.equal((await clearing).operation.failed, false);
  await state.call("close_session");
  assert.deepEqual(state.pool.take("next", "shared"), { snapshot: "private-handle" });
});

test("a cancel before the browser is ready sends nothing", async (t) => {
  const held = gate();
  const state = setup(t, { start: () => held.promise });
  const running = state.execute(state.first);
  await state.reached("start");
  const cancelling = state.call("cancel", { operation: state.first });
  held.resolve();
  assert.equal((await cancelling).operation.phase, "cancelled");
  assert.equal((await running).operation.phase, "cancelled");
  assert(!state.names().includes("run"));
  assert.equal((await state.call("status")).browser, "running");
});

for (const [what, faults] of [
  ["a browser that does not start", { start: failed }],
  ["a script with an uncertain end", { run: failed }],
] as [string, Setup][])
  test(`${what} ends the task and gives its slot back`, async (t) => {
    const state = setup(t, faults);
    assert.deepEqual(await state.execute(state.first), { refused: "no_task" });
    assert.deepEqual(await state.call("status"), { refused: "no_task" });
    assert(state.names().includes("stop"));
    assert(free(state));
  });

test("a crash while idle ends the task", async (t) => {
  const state = setup(t);
  await state.execute(state.first);
  state.crash();
  await turn();
  assert.deepEqual(await state.call("status"), { refused: "no_task" });
  assert(state.names().includes("stop"));
});

test("a failed save ends the task", async (t) => {
  const state = setup(t, { close: failed });
  const { next } = await state.execute(state.first);
  await state.until(100 + 3 * minute);
  assert(!state.names().includes("snapshot"));
  assert.deepEqual(await state.execute(next), { refused: "no_task" });
});

test("close ends the task during a script and can be repeated", async (t) => {
  const state = setup(t, { run: never });
  const running = state.execute(state.first);
  await state.reached("run");
  // The script gets some time to stop.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const closing = state.call("close_session");
  await turn();
  assert.equal(state.lease.aborted, false);
  vi.advanceTimersByTime(minute / 2);
  assert.deepEqual(await closing, { closed: true });
  assert.deepEqual(await running, { refused: "no_task" });
  assert.deepEqual(await state.call("close_session"), { closed: true });
  assert.deepEqual(await state.execute(state.first), { refused: "no_task" });
});

test("closing keeps the last files of a browser that is not saved", async (t) => {
  const held = gate();
  const state = setup(t, {
    run: (_input, signal) => aborted(signal, { stopped: true, tabs: [] }),
    keep: () => {
      state.log.push("keep");
      return held.promise;
    },
  });
  const running = state.execute(state.first);
  await state.reached("run");
  const closing = state.call("close_session");
  await state.reached("keep");
  // The alarm does not stop it too early.
  const alarm = state.until(100 + 3 * minute);
  await turn();
  assert.equal(state.lease.aborted, false);
  assert(!state.names().includes("stop"));
  held.resolve();
  assert.deepEqual(await closing, { closed: true });
  assert.deepEqual(await running, { refused: "no_task" });
  await alarm;
  assert.equal(state.lease.aborted, true);
  assert(!state.names().includes("snapshot"));
  assert(free(state));
});

test("files that cannot be kept do not keep the browser", async (t) => {
  const state = setup(t, { keep: failed });
  await state.execute(state.first);
  assert.deepEqual(await state.call("close_session"), { closed: true });
  assert.equal(state.lease.aborted, true);
  assert(free(state));
});

test("close during the wait for a slot starts nothing", async (t) => {
  const state = setup(t);
  const running = state.execute(state.first);
  assert.deepEqual(await state.call("close_session"), { closed: true });
  assert.deepEqual(await running, { refused: "no_task" });
  assert(!state.names().includes("start"));
  assert(free(state));
});

test("a new instance stops the guest of the old one before anything else", async (t) => {
  const state = setup(t, { run: never });
  void state.execute(state.first);
  await state.reached("run");
  state.reopen();
  assert.deepEqual(await state.call("status"), { refused: "no_task" });
  assert(!state.names().includes("stop"));
  await state.until(state.at + minute);
  assert(state.names().includes("stop"));
  assert(free(state));
});

test("an unconfirmed stop keeps the slot and the saved profile", async (t) => {
  let works = true;
  const stop = () => (works ? undefined : failed());
  const state = setup(t, { stop });
  const { next } = await state.execute(state.first);
  // The save succeeds. The slot cannot be given back.
  const { release } = state.pool;
  state.pool.release = () => {
    throw new Error("synthetic");
  };
  await state.until(100 + 3 * minute);
  works = false;
  assert.deepEqual(await state.execute(next), { refused: "profile_unavailable" });
  assert.equal(occupy(state).length, 4);
  works = true;
  state.pool.release = release;
  await state.until(state.at + minute);
  assert.equal((await state.execute(next)).operation.phase, "completed");
});

test("a late start is stopped again before its slot is free", async (t) => {
  const held = gate();
  const state = setup(t, { start: () => held.promise });
  const running = state.execute(state.first);
  await state.reached("start");
  assert.deepEqual(await state.call("close_session"), { closed: true });
  assert(!free(state));
  held.resolve();
  assert.deepEqual(await running, { refused: "no_task" });
  assert.deepEqual(state.names(), ["start", "stop", "stop"]);
  assert(free(state));
});

test("a start that never ends loses its browser after two minutes", async (t) => {
  const state = setup(t, { start: (lease) => aborted(lease).then(failed) });
  const running = state.execute(state.first);
  await state.reached("start");
  await state.until(state.at + 2 * minute - 1);
  assert.equal((await state.call("status")).operation.phase, "accepted");
  await state.until(state.at + 1);
  assert.deepEqual(await running, { refused: "no_task" });
});

test("a saved copy has seven minutes to start and stays if that is not enough", async (t) => {
  const one = setup(t, { profile: "shop" });
  await one.execute(one.first);
  await one.call("close_session");
  const two = setup(t, {
    profile: "shop",
    pool: one.pool,
    prepare: () => aborted(two.lease).then(failed),
  });
  const running = two.execute(two.first);
  await two.reached("start");
  await two.until(two.at + 7 * minute - 1);
  assert.equal((await two.call("status")).operation.phase, "accepted");
  await two.until(two.at + 1);
  assert.deepEqual(await running, { refused: "no_task" });
  const three = setup(t, { profile: "shop", pool: one.pool });
  await three.execute(three.first);
  assert.equal(started(three)[0].kind, "restore");
});

test("a copy that is late again and again is given up", async (t) => {
  const one = setup(t, { profile: "shop" });
  await one.execute(one.first);
  await one.call("close_session");
  async function late() {
    const next = setup(t, {
      profile: "shop",
      pool: one.pool,
      start: () => aborted(next.lease).then(failed),
    });
    const running = next.execute(next.first);
    await next.reached("start");
    await next.until(next.at + 7 * minute);
    assert.deepEqual(await running, { refused: "no_task" });
  }
  await late();
  await late();
  await late();
  one.at += 60 * minute;
  assert.deepEqual(one.pool.take("1", "shop"), { snapshot: "private-handle", optional: true });
});

test("a copy that was given up is told to the guest", async (t) => {
  const one = setup(t, { profile: "shop" });
  await one.execute(one.first);
  await one.call("close_session");
  const two = setup(t, { profile: "shop", pool: one.pool, prepare: notYet });
  for (const _ of [1, 2, 3])
    // oxlint-disable-next-line no-await-in-loop -- One try after another.
    assert.deepEqual(await two.execute(two.first), unavailable);
  one.at += 60 * minute;
  two.faults.prepare = null;
  await two.execute(two.first);
  const copy = { kind: "restore", snapshot: "private-handle" };
  assert.deepEqual(started(two), [copy, copy, copy, { ...copy, optional: true }]);
});

test("a script that does not stop loses its browser after 30 seconds", async (t) => {
  const limited = setup(t, { run: never });
  const lost = limited.execute(limited.first);
  await limited.reached("run");
  await limited.until(100 + 10 * minute);
  assert.equal((await limited.call("status")).operation.phase, "dispatched");
  await limited.until(100 + 10.5 * minute);
  assert.deepEqual(await lost, { refused: "no_task" });

  const cancelled = setup(t, { run: never });
  void cancelled.execute(cancelled.first);
  await cancelled.reached("run");
  const cancelling = cancelled.call("cancel", { operation: cancelled.first });
  await turn();
  await cancelled.until(100 + 0.5 * minute);
  assert.deepEqual(await cancelling, { refused: "no_task" });
  assert(cancelled.names().includes("stop"));
});

test("a save that never ends loses the profile after five minutes", async (t) => {
  const state = setup(t, { snapshot: never });
  const { next } = await state.execute(state.first);
  await state.until(100 + 8 * minute - 1);
  assert.deepEqual(await state.execute(next), { refused: "saving" });
  await state.until(100 + 8 * minute);
  assert.deepEqual(await state.execute(next), { refused: "no_task" });
  assert(free(state));
});

test("a shutdown that never answers does not block later calls", async (t) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const state = setup(t, { stop: never });
  await state.execute(state.first);
  const closing = assert.rejects(state.call("close_session"), /Late reply/u);
  await state.reached("stop");
  vi.advanceTimersByTime(minute / 2);
  await closing;
  assert.deepEqual(await state.call("status"), { refused: "no_task" });
  assert(!free(state));
  assert.equal(state.alarm, state.at + minute);
});

const work = (extra?: object) => ({ profile: "work", ...extra });
const started = ({ log }) => log.filter(([name]) => name === "start").map(([, launch]) => launch);

test("closing saves a named profile for the next task", async (t) => {
  const one = setup(t, work());
  await one.execute(one.first);
  const two = setup(t, work({ pool: one.pool }));
  assert.deepEqual(await two.execute(two.first), {
    refused: "profile_in_use",
    use: "idle",
    freeAt: new Date(100 + 3 * minute).toISOString(),
  });
  assert.deepEqual(await one.call("close_session"), { closed: true });
  assert.deepEqual(await one.call("status"), { refused: "no_task" });
  assert.deepEqual(one.names().slice(-4), ["close", "snapshot", "stop", "stop"]);
  // The refused operation is still unused.
  assert.equal((await two.execute(two.first)).operation.phase, "completed");
  assert.deepEqual(started(two), [{ kind: "restore", snapshot: "private-handle" }]);
});

test("an idle task lends its named profile and gets the newest copy back", async (t) => {
  const one = setup(t, work());
  const { next } = await one.execute(one.first);
  await one.until(100 + 3 * minute);
  const two = setup(t, work({ pool: one.pool, snapshot: () => "newer" }));
  await two.execute(two.first);
  assert.equal((await one.execute(next)).refused, "profile_in_use");
  await two.call("close_session");
  assert.equal((await one.execute(next)).operation.phase, "completed");
  assert.deepEqual(started(one), [{ kind: "fresh" }, { kind: "restore", snapshot: "newer" }]);
});

test("a refused task learns how the profile is used", async (t) => {
  const { promise, resolve } = gate();
  const saving = gate();
  const snapshot = () => saving.promise;
  const one = setup(t, work({ run: () => promise, snapshot }));
  const two = setup(t, work({ pool: one.pool }));
  const refused = async (use, freeAt = null) =>
    assert.deepEqual(await two.execute(two.first), { refused: "profile_in_use", use, freeAt });
  const running = one.execute(one.first, { keepOpenMinutes: 10 });
  await one.reached("run");
  await refused("running");
  resolve(outcome());
  await running;
  await refused("idle", new Date(100 + 10 * minute).toISOString());
  await one.until(100 + 10 * minute);
  await one.reached("snapshot");
  await refused("ending");
  // An instance that lost its browser has not given the profile back yet.
  one.reopen();
  await refused("ending");
  two.faults.usage = failed;
  await refused("unknown");
});

test("a task that closes during its script is returning the profile", async (t) => {
  const { promise, resolve } = gate();
  const one = setup(t, work({ run: () => promise }));
  const two = setup(t, work({ pool: one.pool }));
  const running = one.execute(one.first);
  await one.reached("run");
  const closing = one.call("close_session");
  // Let the close reach the point where it waits for the script.
  await new Promise(setImmediate);
  assert.equal((await two.execute(two.first)).use, "ending");
  resolve(outcome());
  await Promise.allSettled([running, closing]);
});

test("nobody is asked about a run without a recorded task", async (t) => {
  let asked = 0;
  const usage = () => {
    asked += 1;
    return { use: "ending", freeAt: null };
  };
  const state = setup(t, work({ usage }));
  state.pool.take("1", "work");
  assert.deepEqual(await state.execute(state.first), {
    refused: "profile_in_use",
    use: "unknown",
    freeAt: null,
  });
  assert.equal(asked, 0);
});

test("a task that gives no answer delays the refusal by five seconds", async (t) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const one = setup(t, work());
  await one.execute(one.first);
  const asked = gate();
  const usage = () => {
    asked.resolve();
    return never();
  };
  const two = setup(t, work({ pool: one.pool, usage }));
  const waiting = two.execute(two.first);
  await asked.promise;
  vi.advanceTimersByTime(5000);
  assert.deepEqual(await waiting, { refused: "profile_in_use", use: "unknown", freeAt: null });
});

test("a Chrome that does not start costs a named profile nothing", async (t) => {
  const one = setup(t, { profile: "shop" });
  await one.execute(one.first);
  await one.call("close_session");
  const two = setup(t, { profile: "shop", pool: one.pool, start: notYet });
  assert.deepEqual(await two.execute(two.first), unavailable);
  two.faults.start = null;
  assert.equal((await two.execute(two.first)).result.loginsLost, undefined);
  await two.call("close_session");
  // Neither does another failure, which ends the task.
  const three = setup(t, { profile: "shop", pool: one.pool, start: failed });
  assert.deepEqual(await three.execute(three.first), { refused: "no_task" });
  // A copy that was given up is not tried for ever.
  const { take } = one.pool;
  one.pool.take = (...args) => ({ ...take(...args), optional: true });
  const four = setup(t, { profile: "shop", pool: one.pool, start: failed });
  assert.deepEqual(await four.execute(four.first), { refused: "no_task" });
  one.pool.take = take;
  const five = setup(t, { profile: "shop", pool: one.pool });
  const { next, result } = await five.execute(five.first);
  assert.deepEqual(started(five), [{ kind: "fresh" }]);
  assert.equal(result.loginsLost, true);
  assert.equal((await five.execute(next)).result.loginsLost, undefined);
});

// The first thing in a browser that started without the logins of its profile.
const beforeScripts = {
  async "a takeover"(state) {
    const screen = visit(state);
    const ready = screen.heard((message) => message.hands?.ready);
    screen.ask({ start: true });
    await ready;
    const returned = screen.heard((message) => message.note === "returned");
    screen.ask({ return: true });
    await returned;
  },
  "a cleared site": (state) =>
    state.call("clear_site_data", {
      operation: state.first,
      site: "example.com",
      confirm: "example.com",
    }),
};
for (const [what, act] of Object.entries(beforeScripts))
  for (const [how, snapshots] of Object.entries({ lost: [], unusable: ["outdated"] }))
    test(`after ${what} in place of a ${how} copy the agent still hears of it`, async (t) => {
      const shared = { profile: "shop", clear: async () => ({ cleared: true, tabs: [page(1)] }) };
      const one = setup(t, { ...shared, snapshot: () => snapshots[0] });
      await one.execute(one.first);
      if (how === "lost") {
        one.crash();
        await turn();
        await turn();
      } else await one.call("close_session");
      const two = setup(t, { ...shared, pool: one.pool, run: asking });
      await act(two);
      await two.call("close_session");
      const three = setup(t, { ...shared, pool: one.pool });
      const { result } = await three.execute(three.first);
      assert.deepEqual(started(three), [{ kind: "restore", snapshot: "private-handle" }]);
      assert.equal(result.loginsLost, true);
      await three.call("close_session");
      const four = setup(t, { ...shared, pool: one.pool });
      assert.equal((await four.execute(four.first)).result.loginsLost, undefined);
    });

test("a refused operation gives a named copy back unused", async (t) => {
  const state = setup(t, work());
  const { next } = await state.execute(state.first);
  await state.until(100 + 3 * minute);
  assert.deepEqual(await state.execute(next, { repeats: state.first }), {
    refused: "nothing_to_repeat",
  });
  await state.execute(next);
  assert.deepEqual(started(state).at(-1), { kind: "restore", snapshot: "private-handle" });
});

test("a copy that could not be used is reported with the first result", async (t) => {
  const state = setup(t, work({ snapshot: () => "outdated" }));
  const first = await state.execute(state.first);
  assert.equal(first.result.loginsLost, undefined);
  await state.until(100 + 3 * minute);
  const second = await state.execute(first.next);
  assert.deepEqual(started(state).at(-1), { kind: "restore", snapshot: "outdated" });
  assert.equal(second.result.loginsLost, true);
  // Also for a caller that asks later.
  const { result } = await state.call("status", { operation: first.next });
  assert.equal(result.loginsLost, true);
  assert.equal((await state.execute(second.next)).result.loginsLost, undefined);
});

const unavailable = { refused: "logins_unavailable" };
const notYet = () => Promise.reject(new Refusal("logins_unavailable"));
for (const profile of [null, "shop"])
  test(`a copy that cannot move yet stays, with the profile ${profile}`, async (t) => {
    const state = setup(t, { run: asking, profile });
    const { next } = await state.execute(state.first);
    await state.until(state.at + 12 * minute);
    const copy = { kind: "restore", snapshot: "private-handle" };
    state.faults.prepare = notYet;
    assert.deepEqual(await state.execute(next), unavailable);
    assert(free(state));
    // Also for a caller that asks later.
    assert.deepEqual(await state.call("status", { operation: next }), unavailable);
    const now = await state.call("status");
    assert.deepEqual([now.next, now.browser, now.operation.personNeeded], [next, "stopped", true]);
    // The owner sees the request again.
    const screen = visit(state);
    const failure = screen.heard((message) => message.note?.refused);
    screen.ask({ start: true });
    assert.deepEqual((await failure).note, unavailable);
    assert.deepEqual(screen.now().request, request);
    state.reopen();
    state.faults.prepare = null;
    assert.equal((await state.execute(next)).operation.phase, "completed");
    assert.deepEqual(started(state).slice(1), [copy, copy, copy]);
  });

test("a first call that cannot open the profile yet can be repeated", async (t) => {
  const one = setup(t, { profile: "shop" });
  await one.execute(one.first);
  await one.call("close_session");
  const two = setup(t, { profile: "shop", pool: one.pool, prepare: notYet });
  assert.deepEqual(await two.execute(two.first), unavailable);
  assert.equal((await two.call("status")).browser, "not_started");
  two.faults.prepare = null;
  assert.equal((await two.execute(two.first)).result.loginsLost, undefined);
  // A close meanwhile ends the task and keeps the copy.
  await two.call("close_session");
  const held = Promise.withResolvers<void>();
  const three = setup(t, { profile: "shop", pool: one.pool, prepare: () => held.promise });
  const running = three.execute(three.first);
  await three.reached("start");
  const closing = three.call("close_session");
  held.reject(new Refusal("logins_unavailable"));
  await closing;
  assert.deepEqual(await running, { refused: "no_task" });
  const four = setup(t, { profile: "shop", pool: one.pool });
  await four.execute(four.first);
  assert.equal(started(four)[0].kind, "restore");
});

// What the profile holds after act was the first thing in an empty browser.
async function replaced(t, faults, act) {
  const copies = ["outdated", "newer"];
  const state = setup(t, work({ ...faults, snapshot: () => copies.shift() }));
  const { next } = await state.execute(state.first);
  await state.until(100 + 3 * minute);
  await act(state, next);
  await state.call("close_session");
  return (state.pool.take("last", "work") as { snapshot?: string }).snapshot;
}

test("an empty browser replaces the copy once the agent knows", async (t) => {
  assert.equal(await replaced(t, {}, (state, next) => state.execute(next)), "newer");
});

test("a site that was cleared in an empty browser stays cleared", async (t) => {
  const faults = { clear: async () => ({ cleared: true, tabs: [page(1)] }) };
  const site = "example.com";
  const copy = await replaced(t, faults, (state, operation) =>
    state.call("clear_site_data", { operation, site, confirm: site }),
  );
  assert.equal(copy, "newer");
});

test("an empty browser that nobody heard of keeps the copy", async (t) => {
  const held = gate();
  const begun = gate();
  let starts = 0;
  function start() {
    starts += 1;
    if (starts < 2) return undefined;
    begun.resolve();
    return held.promise;
  }
  const copy = await replaced(t, { start }, async (state, next) => {
    const running = state.execute(next);
    await begun.promise;
    const cancelled = state.call("cancel", { operation: next });
    held.resolve();
    await Promise.all([running, cancelled]);
  });
  assert.equal(copy, "outdated");
});

test("an alarm is set before a browser is taken", async (t) => {
  const state = setup(t);
  const held = gate();
  const taken = gate();
  (state.pool as Faults).take = () => {
    taken.resolve();
    return held.promise;
  };
  const running = state.execute(state.first);
  await taken.promise;
  assert.equal(state.alarm, state.at + minute);
  held.resolve({ refused: "too_many_browsers" });
  assert.deepEqual(await running, { refused: "too_many_browsers" });
});

test("a closing task has ended before its profile is free", async (t) => {
  const state = setup(t, work());
  const { next } = await state.execute(state.first);
  const { release } = state.pool;
  let status;
  state.pool.release = (...args) => {
    status = state.call("status", { operation: next });
    release(...args);
  };
  await state.call("close_session");
  assert.deepEqual(await status, { refused: "no_task" });
});

test("a lost reply about a named profile keeps its copy", async (t) => {
  const state = setup(t, work());
  const { next } = await state.execute(state.first);
  await state.until(100 + 3 * minute);
  const { take } = state.pool;
  state.pool.take = (...args) => {
    take(...args);
    throw new Error("synthetic");
  };
  await assert.rejects(state.execute(next));
  state.pool.take = take;
  state.reopen();
  await state.until(state.at + minute);
  assert.equal((await state.execute(next)).operation.phase, "completed");
  assert.deepEqual(started(state).at(-1), { kind: "restore", snapshot: "private-handle" });
});

test("a lost reply never brings an earlier copy back", async (t) => {
  const one = setup(t, work());
  const { next } = await one.execute(one.first);
  await one.until(100 + 3 * minute);
  const two = setup(t, work({ pool: one.pool, snapshot: () => "newer" }));
  await two.execute(two.first);
  await two.call("close_session");
  const { take } = one.pool;
  one.pool.take = (...args) => {
    take(...args);
    throw new Error("synthetic");
  };
  await assert.rejects(one.execute(next));
  one.pool.take = take;
  await one.execute(next);
  assert.deepEqual(started(one).at(-1), { kind: "restore", snapshot: "newer" });
});

test("a task that is closing admits nothing", async (t) => {
  const held = gate();
  const state = setup(t, work({ run: () => held.promise }));
  const running = state.execute(state.first);
  await state.reached("run");
  const closing = state.call("close_session");
  assert.deepEqual(await state.execute(crypto.randomUUID()), { refused: "no_task" });
  held.resolve(outcome());
  const { next } = await running;
  assert.deepEqual(await state.execute(next), { refused: "no_task" });
  await closing;
  assert.equal(started(state).length, 1);
});

test("closing during a script stops it and still saves a named profile", async (t) => {
  const state = setup(
    t,
    work({ run: (_input, signal) => aborted(signal, { stopped: true, tabs: [] }) }),
  );
  const running = state.execute(state.first);
  await state.reached("run");
  const closing = state.call("close_session");
  const again = state.call("close_session");
  assert.equal((await running).operation.phase, "unknown");
  assert.deepEqual([await closing, await again], [{ closed: true }, { closed: true }]);
  assert.equal(state.names().filter((name) => name === "snapshot").length, 1);
  assert.deepEqual(state.pool.take("1", "work"), { snapshot: "private-handle" });
});

test("closing during the start waits and saves a named profile", async (t) => {
  const held = gate();
  const state = setup(t, work({ start: () => held.promise }));
  const running = state.execute(state.first);
  await state.reached("start");
  const closing = state.call("close_session");
  held.resolve();
  assert.deepEqual(await closing, { closed: true });
  assert.equal((await running).operation.phase, "cancelled");
  assert.deepEqual(state.pool.take("1", "work"), { snapshot: "private-handle" });
});

test("closing gives up on a script that does not stop", async (t) => {
  const state = setup(t, work({ run: never }));
  const running = state.execute(state.first);
  await state.reached("run");
  const closing = state.call("close_session");
  await turn();
  await state.until(100 + 0.5 * minute);
  assert.deepEqual(await closing, { closed: true });
  assert.deepEqual(await running, { refused: "no_task" });
  assert(!state.names().includes("snapshot"));
  assert.deepEqual(state.pool.take("1", "work"), { snapshot: null, lost: true });
});

test("a copy reaches the named profile even if the first try fails", async (t) => {
  const state = setup(t, work());
  await state.execute(state.first);
  const { release } = state.pool;
  state.pool.release = failed;
  await state.until(100 + 3 * minute);
  assert.equal(state.pool.take("1", "work").refused, "profile_in_use");
  state.pool.release = release;
  state.reopen();
  await state.until(state.at + minute);
  assert.deepEqual(state.pool.take("1", "work"), { snapshot: "private-handle" });
});

test("a crash keeps no copy of a named profile", async (t) => {
  const state = setup(t, work());
  const { next } = await state.execute(state.first);
  await state.until(100 + 3 * minute);
  await state.execute(next);
  state.crash();
  await turn();
  await turn();
  assert.deepEqual(state.pool.take("1", "work"), { snapshot: null, lost: true });
});

const asking = () =>
  outcome({
    personNeeded: true,
    message: "Solve it",
    address: "https://a.example/",
    text: "Asked",
  });
// A socket sends no request of its own.
const live = (hand: string | null) =>
  ({ hand, upgrade: true, until: Date.now() + 1000 }) as Sending;
const act = (state: World, hand?: string) => state.task.desk("/live", live(hand));
// A page of the owner. It keeps every state that it gets and why its connection
// closed.
interface Screen {
  got: any[];
  now: () => any;
  type: (...messages: string[]) => Promise<void>;
  ask: (message: object) => unknown;
  heard: (find: (message: any) => unknown, from?: number) => Promise<any>;
  reach: (find: (message: any) => unknown) => Promise<any>;
  start: () => Promise<any>;
}
function visit(state: World, hand: string | null = null) {
  const screen = { got: [] } as Screen;
  const connection = {
    send: (text: string) => screen.got.push(JSON.parse(text)),
  } as unknown as Page;
  const { hear, ...rest } = state.task.connect(connection, hand);
  screen.now = () => screen.got.at(-1);
  // What Selkies' page sends, on a new connection.
  screen.type = async (...messages) => {
    await act(state, screen.now().hands?.hand ?? crypto.randomUUID());
    for (const data of messages)
      typing.dispatchEvent(Object.assign(new Event("message"), { data }));
  };
  screen.ask = (message) => hear(JSON.stringify(message));
  // Wait for a state that is not the present one.
  screen.heard = (find, from = screen.got.length) =>
    eventually(() => screen.got.slice(from).find(find));
  screen.reach = (find) => screen.heard(find, screen.got.length - 1);
  screen.start = () => {
    const ready = screen.heard((message) => message.hands?.ready);
    screen.ask({ start: true });
    return ready;
  };
  return Object.assign(screen, rest);
}
const request = { message: "Solve it" };
const address = "https://a.example/";

async function takeOver(t, options = {}) {
  const state = setup(t, { run: asking, ...options });
  const { next, operation } = await state.execute(state.first);
  assert.equal(operation.personNeeded, true);
  const screen = visit(state);
  await screen.start();
  return { state, screen, next };
}

test("the owner looks at the browser while a script runs", async (t) => {
  const held = gate();
  const state = setup(t, { run: () => held.promise });
  const screen = visit(state);
  const { over, ...before } = screen.now();
  assert.equal(over, undefined);
  assert.deepEqual(before, {
    profile: null,
    browser: "stopped",
    working: false,
    since: null,
    until: null,
    request: null,
    startable: true,
    control: null,
    screen: null,
    note: null,
  });
  const running = state.execute(state.first);
  const seen = await screen.heard((message) => message.screen === 1);
  assert.deepEqual([seen.browser, seen.working, seen.startable], ["running", true, false]);

  // It only looks. The runtime passes on no input, and nothing starts.
  const look = () => state.task.desk("/live", live(null));
  await look();
  for (const data of ["SETTINGS,{}", "START_VIDEO", "kd,97", "m,1,2,1,0", "cw,aGk="])
    typing.dispatchEvent(Object.assign(new Event("message"), { data }));
  assert.deepEqual(state.desk.passed, [
    [false, "SETTINGS,{}"],
    [false, "START_VIDEO"],
  ]);
  assert.equal(await act(state, crypto.randomUUID()), null);
  // Nor can the owner stop the browser now.
  screen.ask({ start: true });
  screen.ask({ stop: true });
  await turn();
  assert.equal((await state.call("status")).operation.phase, "dispatched");

  // The request of the agent arrives by itself, on every page.
  const other = visit(state);
  const both = [screen, other].map(({ heard }) => heard((message) => message.request));
  held.resolve(asking());
  await running;
  for (const shown of await Promise.all(both))
    assert.deepEqual([shown.request, shown.startable, shown.working], [request, true, false]);
});

test("the owner starts between two scripts without a request", async (t) => {
  const state = setup(t);
  const { next } = await state.execute(state.first);
  const screen = visit(state);
  assert.deepEqual([screen.now().request, screen.now().startable], [null, true]);
  const { hands } = await screen.start();
  assert.deepEqual([hands.ready, hands.typed, hands.lost], [true, false, null]);
  assert.equal(await act(state, crypto.randomUUID()), null);
  assert.equal(screen.now().request, null);
  assert.deepEqual(await state.execute(next), { refused: "owner_in_control" });
  // Nobody asked for a person, so nobody does after a page that was left alone.
  screen.left();
  await state.until(state.at + 6 * minute);
  await turn();
  const { operation } = await state.call("status");
  assert.deepEqual([operation.phase, operation.personNeeded], ["completed", false]);
});

test("the owner acts instead of the agent and gives the browser back", async (t) => {
  const { state, screen, next } = await takeOver(t);
  assert.deepEqual(screen.now().request, request);
  const during = await state.call("status");
  assert.deepEqual([during.operation.phase, during.next], ["dispatched", null]);
  assert.deepEqual(await state.execute(next), { refused: "owner_in_control" });
  assert.deepEqual(await state.call("cancel", { operation: next }), {
    refused: "owner_in_control",
  });
  // The outcome of an earlier operation is still there.
  assert.equal((await state.execute(state.first)).operation.phase, "completed");

  const { hand } = screen.now().hands;
  // Only the messages of the page that acts have a meaning.
  for (const wish of [{ url: "x" }, { text: "x" }, null, 1]) screen.ask(wish as object);
  await screen.type("_gz,1", "m,1,2,1,0", "kd,97");
  const { passed } = state.desk;
  assert.deepEqual(passed, [
    [true, "m,1,2,1,0"],
    [true, "kd,97"],
  ]);

  screen.ask({ return: true });
  typing.dispatchEvent(Object.assign(new Event("message"), { data: "kd,98" }));
  assert.equal(await act(state, hand), null);
  assert.equal(passed.length, 2);
  // The old screen has ended before the agent goes on, and the page sees a new one.
  const after = await screen.heard((message) => message.screen === 2 && message.startable);
  assert.deepEqual(
    [after.note, after.control, after.request, after.startable],
    ["returned", null, null, true],
  );
  // Nothing says "working" while the takeover ends, and nothing can start.
  const ending = screen.got.filter(({ note }) => note === "returned");
  assert(ending.every(({ working }) => !working) && !ending[0].startable);
  const status = await state.call("status");
  assert.deepEqual([status.operation.phase, status.operation.personNeeded], ["completed", false]);
  assert.notEqual(status.next, next);
  assert.equal((await state.execute(status.next)).operation.phase, "completed");
  // The page no longer asks to go back to the agent.
  assert.equal(screen.now().note, null);
  const names = state.names();
  assert(names.indexOf("quiet") < names.indexOf("end desk"));
  assert(names.indexOf("end desk") < names.lastIndexOf("quiet"));
});

test("a browser that was given back stops soon if the agent does not go on", async (t) => {
  const { state, screen } = await takeOver(t);
  screen.ask({ return: true });
  await screen.heard((message) => message.startable);
  await state.until(state.at + 3 * minute - 1);
  assert.equal((await state.call("status")).browser, "running");
  await state.until(state.at + 1);
  const { browser, next } = await state.call("status");
  assert.equal(browser, "stopped");
  assert.equal((await state.execute(next)).operation.phase, "completed");
});

test("a page that opens later shows that the browser was given back", async (t) => {
  const { state, screen } = await takeOver(t);
  screen.ask({ return: true });
  // The screen that ends with the takeover is no longer there to load.
  assert.equal((await screen.heard((message) => message.note)).screen, null);
  const { note, screen: number } = await screen.reach((message) => message.startable);
  assert.deepEqual([note, number], ["returned", 2]);
  const later = visit(state);
  assert.equal(later.now().note, "returned");
  // What acts next makes that out of date.
  await later.start();
  assert.equal(visit(state).now().note, null);
  later.ask({ return: true });
  await later.reach((message) => message.startable);
  await state.execute((await state.call("status")).next);
  assert.deepEqual([screen.now().note, visit(state).now().note], [null, null]);
});

test("only the owner who acts moves files, and that is use of the browser", async (t) => {
  const { state, screen } = await takeOver(t);
  const { hand } = screen.now().hands;
  const until = state.at + 1000;
  const move = (by, method, path = "/api/upload") =>
    state.task.desk(path, {
      hand: by,
      upgrade: false,
      until,
      sent: { method, headers: {} as never, body: null },
    });
  assert.equal(await move(null, "GET", "/api/files/a"), null);
  assert.equal(await move(crypto.randomUUID(), "POST"), null);
  assert.deepEqual(state.desk.passed, []);
  await state.until(state.at + 9 * minute);
  const answer = await move(hand, "GET", "/api/files/a");
  assert.equal(await answer.text(), "synthetic");
  await state.until(state.at + 9 * minute);
  assert.equal(screen.now().control, "you");
  assert.equal(screen.now().hands.sent, false);
  // A slow transfer is use, too.
  const slow = gate();
  state.faults.move = () => slow.promise;
  const sending = move(hand, "POST");
  await turn();
  assert.equal(screen.now().hands.sent, true);
  await state.until(state.at + 11 * minute);
  assert.equal(screen.now().control, "you");
  slow.resolve();
  await sending;
  assert.deepEqual(state.desk.passed, [
    [true, "GET", "/api/files/a"],
    [true, "POST", "/api/upload"],
  ]);
  state.faults.move = async () => {
    throw new Error("Synthetic");
  };
  await assert.rejects(move(hand, "POST"));
  assert.equal(state.moving.aborted, false);
  screen.ask({ return: true });
  assert.equal(state.moving.aborted, true);
  await screen.heard((message) => message.screen === 2 && message.startable);
  assert.equal(await move(hand, "GET", "/api/files/a"), null);
});

for (const profile of [null, "shop"])
  test(`the owner stops the browser with the profile ${profile}`, async (t) => {
    const { state, screen } = await takeOver(t, { profile });
    await screen.type("kd,97");
    screen.ask({ return: true });
    await screen.reach((message) => message.startable);
    assert.equal(screen.now().note, "returned");
    screen.ask({ stop: true });
    screen.ask({ stop: true });
    await screen.reach((message) => message.browser === "stopped");
    assert.equal(state.names().filter((name) => name === "snapshot").length, 1);
    // The task goes on, with its logins.
    const { next, browser } = await state.call("status");
    assert.equal(browser, "stopped");
    await state.execute(next);
    assert.deepEqual(started(state).at(-1), { kind: "restore", snapshot: "private-handle" });
  });

test("the owner stops the browser from the list while acting in it", async (t) => {
  const { state, screen } = await takeOver(t);
  screen.left();
  state.task.stop();
  await state.reached("snapshot");
  await turn();
  const { browser, operation } = await state.call("status");
  assert.deepEqual([browser, operation.phase], ["stopped", "completed"]);
  // Without a browser this does nothing.
  state.task.stop();
  assert.equal(visit(state).now().browser, "stopped");
});

for (const [what, fault] of [
  ["screen that never ends", "endDesk"],
  ["tab list that never comes", "quiet"],
])
  test(`a ${what} does not keep the browser for ever`, async (t) => {
    const { state, screen } = await takeOver(t);
    state.faults[fault] = never;
    screen.ask({ return: true });
    await state.until(state.at + 15 * minute);
    await turn();
    assert.equal(state.names().includes("stop"), true);
    assert.deepEqual(await state.call("status"), { refused: "no_task" });
  });

test("a screen that might still run after a takeover ends the task", async (t) => {
  const { state, screen } = await takeOver(t);
  state.faults.endDesk = failed;
  screen.ask({ return: true });
  await state.reached("stop");
  assert.deepEqual(await state.call("status"), { refused: "no_task" });
});

test("a browser without a screen still works for the agent", async (t) => {
  const state = setup(t, { run: asking, desk: () => null });
  await state.execute(state.first);
  const screen = visit(state);
  const failure = screen.heard((message) => message.note === "failed");
  screen.ask({ start: true });
  await failure;
  await screen.reach((message) => message.startable);
  const { operation } = await state.call("status");
  assert.deepEqual([operation.phase, operation.personNeeded], ["completed", true]);
  // The owner can try again.
  state.faults.desk = null;
  await screen.start();
});

test("a browser whose screen is gone goes back to the agent", async (t) => {
  const { state, screen } = await takeOver(t);
  await screen.type("m,1,2,1,0");
  state.faults.desk = () => null;
  const lost = screen.heard((message) => message.note === "lost");
  state.desk.exit();
  await lost;
  await screen.reach((message) => message.startable);
  const { operation } = await state.call("status");
  assert.deepEqual([operation.phase, operation.personNeeded], ["completed", false]);
});

test("a return while the screen starts again stays a return", async (t) => {
  const starts = gate();
  const { state, screen } = await takeOver(t);
  await screen.type("m,1,2,1,0");
  state.faults.desk = () => starts.promise.then(() => null);
  const gone = screen.heard((message) => message.screen === null);
  state.desk.exit();
  await gone;
  screen.ask({ return: true });
  starts.resolve();
  await screen.reach((message) => message.startable);
  assert.equal((await state.call("status")).operation.phase, "completed");
});

test("captures that never end give the browser up", async (t) => {
  const state = setup(t, { run: asking, quiet: never });
  await state.execute(state.first);
  const screen = visit(state);
  screen.ask({ start: true });
  await state.reached("quiet");
  await state.until(state.at + 5 * minute);
  await turn();
  assert.equal(screen.now().over, true);
});

test("captures that end late leave the owner the usual time", async (t) => {
  const captures = gate();
  const state = setup(t, { run: asking, quiet: () => captures.promise });
  await state.execute(state.first);
  const screen = visit(state);
  const ready = screen.start();
  await state.reached("quiet");
  await state.until(state.at + 2.5 * minute);
  captures.resolve();
  await ready;
  await state.until(state.at + 5 * minute);
  assert.equal(screen.now().control, "you");
});

test("closing during the start of the owner's browser ends the takeover", async (t) => {
  const starts = gate();
  const state = setup(t, { run: asking, profile: "shop" });
  await state.execute(state.first);
  await state.until(state.at + 12 * minute);
  state.faults.start = () => starts.promise;
  const screen = visit(state);
  state.log.length = 0;
  screen.ask({ start: true });
  await state.reached("start");
  assert.deepEqual([screen.now().browser, screen.now().hands.ready], ["starting", false]);
  const closed = state.call("close_session");
  await turn();
  starts.resolve();
  await closed;
  await turn();
  assert.equal(screen.now().over, true);
  assert.equal(visit(state).now().over, true);
});

test("a second page joins a takeover that still waits for its browser", async (t) => {
  const starts = gate();
  const state = setup(t, { run: asking });
  await state.execute(state.first);
  await state.until(state.at + 12 * minute);
  state.faults.prepare = () => starts.promise;
  const [first, second] = [visit(state), visit(state)];
  first.ask({ start: true });
  const ready = second.start();
  await turn();
  assert.deepEqual([first.now().control, second.now().control], ["other", "you"]);
  assert.equal(visit(state).now().control, "other");
  starts.resolve();
  await ready;
  assert.equal(state.names().filter((name) => name === "start").length, 2);
});

test("a page cannot start while the browser is given back", async (t) => {
  const listing = gate();
  const { state, screen } = await takeOver(t);
  state.faults.quiet = () => listing.promise;
  screen.ask({ return: true });
  await state.reached("end desk");
  const late = visit(state);
  late.ask({ start: true });
  await turn();
  assert.deepEqual([late.now().startable, late.now().control], [false, null]);
  listing.resolve();
  await late.reach((message) => message.startable);
  assert.equal((await state.call("status")).operation.phase, "completed");
});

test("the page knows whether the owner has typed something", async (t) => {
  const { screen } = await takeOver(t);
  const afterwards = async (message) => {
    await screen.type(message);
    await turn();
    return screen.now().hands.typed;
  };
  // A click, Enter and a letter.
  assert.equal(await afterwards("m,1,2,1,0"), false);
  assert.equal(await afterwards("kd,65293"), false);
  assert.equal(await afterwards("kd,97"), true);
});

const press = (from, data) =>
  from.dispatchEvent(Object.assign(new Event("message"), { data: `kd,${data}` }));

test("a page that comes back goes on, unless another one acts", async (t) => {
  const { state, screen } = await takeOver(t);
  const { hand } = screen.now().hands;
  await screen.type();
  const kept = typing;
  screen.left();
  assert.equal(visit(state, crypto.randomUUID()).now().control, "away");
  const again = visit(state, hand);
  assert.deepEqual([again.now().control, again.now().hands.hand], ["you", hand]);
  // Its frame may have lived on.
  press(kept, 97);
  assert.equal(state.desk.passed.length, 1);

  // Another page takes over while the first one is away.
  again.left();
  const other = visit(state);
  assert.equal(other.now().control, "away");
  // Only the page that acts can say anything.
  other.ask({ end: true });
  other.ask({ start: true });
  await turn();
  assert.equal(other.now().control, "you");
  assert.notEqual(other.now().hands.hand, hand);
  press(kept, 98);
  assert.equal(state.desk.passed.length, 1);
  assert.equal(await act(state, hand), null);
  const late = visit(state, hand);
  assert.deepEqual([late.now().control, other.now().control], ["other", "you"]);

  // And nothing starts by itself after the end.
  other.ask({ return: true });
  await other.heard((message) => message.startable);
  assert.equal(visit(state, hand).now().control, null);
  await turn();
  assert.equal((await state.call("status")).operation.phase, "completed");
});

test("an end that Selkies does not confirm costs no logins", async (t) => {
  const { state } = await takeOver(t, { profile: "shop" });
  state.faults.endDesk = () => Promise.reject(new Error("synthetic"));
  await state.call("close_session");
  assert(state.names().includes("snapshot"));
});

test("only the page of the last request can be lost", async (t) => {
  const outcomes = [asking];
  const state = setup(t, { run: () => (outcomes.shift() ?? outcome)() });
  await state.execute(state.first);
  await state.until(state.at + 12 * minute);
  await state.execute((await state.call("status")).next);
  const { hands } = await visit(state).start();
  assert.equal(hands.lost, null);
});

for (const [what, acts, minutes, asks] of [
  ["does nothing", (screen) => screen.type("m,1,2,0,0"), 11, true],
  ["leaves", (screen) => screen.left(), 6, true],
  ["types and leaves", (screen) => screen.type("kd,97").then(screen.left), 6, false],
] as [string, (screen: any) => unknown, number, boolean][])
  test(`an owner who ${what} does not keep the browser`, async (t) => {
    const { state, screen } = await takeOver(t);
    await acts(screen);
    await state.until(state.at + (minutes - 2) * minute);
    assert.equal((await state.call("status")).operation?.phase, "dispatched");
    await state.until(state.at + 2 * minute);
    await turn();
    await turn();
    const status = await state.call("status");
    // The site still asks for a person only if nobody did anything.
    assert.equal(status.operation.personNeeded, asks);
    assert.deepEqual(visit(state).now().request, asks ? request : null);
    // Then the profile is saved as after any script.
    await state.until(state.at + 4 * minute);
    assert.equal((await state.call("status")).browser, "stopped");
  });

test("a stop before the owner has done anything keeps the request", async (t) => {
  const { state, screen } = await takeOver(t);
  screen.ask({ stop: true });
  await screen.reach((message) => message.browser === "stopped");
  assert.deepEqual([screen.now().request, screen.now().control], [request, null]);
  assert.equal((await state.call("status")).operation.personNeeded, true);
});

test("a script that is faster than the owner's start goes on", async (t) => {
  const held = gate();
  const asked = gate();
  const taken = gate();
  const take = () => {
    asked.resolve();
    return taken.promise;
  };
  const state = setup(t, { run: () => held.promise, take });
  await state.call("status");
  const screen = visit(state);
  const running = state.execute(state.first);
  // The script holds the task from here on, but nobody can see that yet.
  await asked.promise;
  assert.equal(screen.now().startable, true);
  screen.ask({ start: true });
  taken.resolve();
  await screen.reach((message) => message.working && message.note === "raced");
  held.resolve(outcome());
  await running;
  assert.deepEqual([screen.now().note, screen.now().control], ["raced", null]);
  assert.equal(state.pool.statistics(0).taken, 0);
});

test("an owner who stays has an hour", async (t) => {
  const { state, screen } = await takeOver(t);
  const wait = async (left) => {
    if (left === 0) return;
    await screen.type("m,1,2,0,0");
    await state.until(state.at + 5 * minute);
    await wait(left - 1);
  };
  await wait(11);
  assert.equal(screen.now().control, "you");
  await wait(2);
  assert.deepEqual([screen.now().control, screen.now().note], [null, "late"]);
});

test("a stopped browser starts again for the owner", async (t) => {
  // The page never finishes loading.
  const state = setup(t, { run: asking, open: never });
  await state.execute(state.first);
  // Ten minutes instead of three, so that the owner can come.
  await state.until(state.at + 9 * minute);
  assert.equal((await state.call("status")).browser, "running");
  await state.until(state.at + 3 * minute);
  assert.equal((await state.call("status")).browser, "stopped");
  const screen = visit(state);
  assert.deepEqual([screen.now().browser, screen.now().request], ["stopped", request]);
  await screen.start();
  assert.equal(state.names().filter((name) => name === "start").length, 2);
  // The page that the agent saw has gone with the browser.
  assert.equal(screen.now().hands.lost, address);
  // Another takeover in the same browser has not seen that page either.
  screen.left();
  await state.until(state.at + 6 * minute);
  await turn();
  const again = visit(state);
  await again.start();
  assert.equal(again.now().hands.lost, address);
  again.ask({ open: true });
  assert.deepEqual(state.log.at(-1), ["open", address]);
  again.ask({ open: true });
  await turn();
  assert.equal(again.now().hands.lost, null);
  assert.equal(state.names().filter((name) => name === "open").length, 1);
  // The agent goes on in that page.
  again.ask({ return: true });
  await again.reach((message) => message.startable);
  await state.execute((await state.call("status")).next);
  assert.deepEqual(state.log.findLast(([name]) => name === "run")[1].last, [5]);
});

test("the owner finds a browser that stopped by itself and its last page", async (t) => {
  const site = "https://shop.example/cart";
  let last = site;
  const state = setup(t, { lastPage: () => last });
  const { task } = state.pool.tasks
    .keys()
    .map((id) => ({ task: id }))
    .next().value;
  const list = () => state.pool.overview().tasks;
  const states = () => list().map((one) => one.state);
  const { next } = await state.execute(state.first);
  await turn();
  assert.deepEqual(states(), ["idle"]);
  const until = state.at + day;
  await state.until(state.at + 4 * minute);
  await turn();
  assert.deepEqual(list(), [
    { task, profile: null, state: "stopped", running: false, since: null, until },
  ]);
  const screen = visit(state);
  assert.deepEqual(
    [screen.now().browser, screen.now().startable, screen.now().lost],
    ["stopped", true, site],
  );
  assert.equal((await screen.start()).hands.lost, site);
  assert.deepEqual(states(), ["owner"]);

  // An owner who opened nothing finds the same page after the next stop.
  last = null;
  screen.ask({ return: true });
  await screen.reach((message) => message.startable);
  screen.ask({ stop: true });
  await screen.reach((message) => message.browser === "stopped");
  assert.equal(screen.now().lost, site);
  assert.equal((await screen.start()).hands.lost, site);
  screen.ask({ open: true });
  assert.deepEqual(state.log.at(-1), ["open", site]);
  screen.ask({ return: true });
  await screen.reach((message) => message.startable);

  // A script goes on somewhere else, so nothing is left to open again.
  assert.deepEqual(await state.execute(next), { refused: "stale_operation" });
  await state.execute((await state.call("status")).next);
  await state.until(state.at + 4 * minute);
  assert.equal(screen.now().browser, "stopped");
  assert.equal("lost" in screen.now(), false);
  await state.call("close_session");
  await turn();
  assert.deepEqual(states(), []);
});

test("no last page stays after the site data is cleared or the task is closed", async (t) => {
  let last = "https://shop.example/cart";
  let asked = 0;
  const lastPage = () => {
    asked += 1;
    return last;
  };
  const wiped = { cleared: true, tabs: [] };
  const state = setup(t, { profile: "shop", lastPage, clear: () => wiped });
  const { next } = await state.execute(state.first);
  await state.until(state.at + 4 * minute);
  const screen = visit(state);
  assert.equal(screen.now().lost, last);
  last = null;
  const site = { site: "shop.example", confirm: "shop.example" };
  const cleared = await state.call("clear_site_data", { operation: next, ...site });
  await state.until(state.at + 4 * minute);
  assert.deepEqual([screen.now().browser, "lost" in screen.now()], ["stopped", false]);
  await state.execute(cleared.next);
  assert.equal(asked, 2);
  await state.call("close_session");
  assert.equal(asked, 2);
});

test("a browser that does not tell its last page is saved all the same", async (t) => {
  const state = setup(t, { lastPage: failed });
  await state.execute(state.first);
  await state.until(state.at + 4 * minute);
  assert(state.lines.some(([message]) => message === "browser saved"));
  const screen = visit(state);
  assert.deepEqual([screen.now().startable, "lost" in screen.now()], [true, false]);
});

test("a profile in use is a refusal that the owner's page can explain", async (t) => {
  const first = setup(t, { run: asking, profile: "shop" });
  await first.execute(first.first);
  await first.until(first.at + 12 * minute);
  const second = setup(t, { profile: "shop", pool: first.pool });
  second.at = first.at;
  await second.execute(second.first);
  const screen = visit(first);
  const refused = screen.heard((message) => message.note);
  screen.ask({ start: true });
  const { note } = await refused;
  assert.deepEqual([note.refused, note.use], ["profile_in_use", "idle"]);
  // The owner can try again.
  await second.call("close_session");
  await turn();
  assert.deepEqual((await screen.start()).note, null);
});

test("the agent can still close a task in which the owner acts", async (t) => {
  const { state, screen } = await takeOver(t, { profile: "shop" });
  assert.deepEqual(await state.call("close_session"), { closed: true });
  await turn();
  assert.equal(screen.now().over, true);
  assert.deepEqual(await state.call("status"), { refused: "no_task" });
});

test("a browser that crashes ends the takeover", async (t) => {
  const { state, screen } = await takeOver(t);
  state.crash();
  await state.reached("stop");
  await turn();
  await turn();
  assert.equal(screen.now().over, true);
});

test("the list of tasks follows each change of a task", async (t) => {
  const held = gate();
  const outcomes = [() => held.promise];
  const state = setup(t, { run: () => (outcomes.shift() ?? asking)(), profile: "shop" });
  const { pool } = state;
  const listed = async () => {
    await turn();
    return pool.overview().tasks.map(({ profile, state: now, running }) => [profile, now, running]);
  };
  assert.deepEqual(await listed(), []);
  const running = state.execute(state.first);
  await state.reached("run");
  assert.deepEqual(await listed(), [["shop", "working", true]]);
  const began = state.at;
  assert.deepEqual(pool.overview().tasks[0].since, began);
  state.at += 500;
  held.resolve(outcome());
  const { next } = await running;
  assert.deepEqual(await listed(), [["shop", "idle", true]]);
  assert.deepEqual(pool.overview().tasks[0].since, began + 500);
  // A list that does not answer costs nothing but itself.
  state.faults.tell = () => Promise.reject(new Error("synthetic"));
  await state.execute(next);
  assert.deepEqual(await listed(), [["shop", "idle", true]]);
  state.faults.tell = null;
  const screen = visit(state);
  await screen.start();
  assert.deepEqual(await listed(), [["shop", "owner", true]]);
  screen.left();
  assert.deepEqual(await listed(), [["shop", "away", true]]);
  // The owner has five minutes to come back.
  const [{ since, until }] = pool.overview().tasks;
  assert.equal(until - since, 5 * minute);
  await state.until(state.at + 6 * minute);
  assert.deepEqual(await listed(), [["shop", "asking", true]]);
  await state.until(state.at + 4 * minute);
  assert.deepEqual(await listed(), [["shop", "asking", false]]);
  assert.deepEqual(pool.overview().tasks[0].since, began + 500);
  // Only scripts count, and only while they run.
  const { scripts, scriptTime, asked, taken } = pool.statistics(0);
  assert.deepEqual([scripts, scriptTime, asked, taken], [2, 500, 1, 1]);
  // The records go a day after the end of the browser, also after a deployment.
  state.reopen();
  await state.until(state.at + 2 * day);
  assert.deepEqual(await listed(), []);
});

test("the list names no stop while the owner acts or the browser is saved", async (t) => {
  const state = setup(t);
  const { pool } = state;
  const { tell } = pool;
  const heard = [];
  pool.tell = (task, news) => {
    heard.push([news.state, news.until]);
    tell(task, news);
  };
  await state.execute(state.first);
  const screen = visit(state);
  await screen.start();
  screen.ask({ return: true });
  await screen.reach(({ note }) => note === "returned");
  await state.until(state.at + 3 * minute);
  await turn();
  for (const name of ["starting", "owner", "saving"]) {
    const ends = heard.filter(([now]) => now === name).map(([, until]) => until);
    assert.deepEqual([...new Set(ends)], [null], name);
  }
});

test("the list learns of an end that it has missed", async (t) => {
  const state = setup(t, { run: asking });
  await state.execute(state.first);
  let calls = 0;
  state.faults.tell = () => {
    calls += 1;
    return calls < 3 ? Promise.reject(new Error("synthetic")) : null;
  };
  await state.call("close_session");
  for (const _ of [1, 2, 3])
    // oxlint-disable-next-line no-await-in-loop -- One try after another.
    await turn();
  assert.equal(calls, 3);
  assert.deepEqual(state.pool.overview().tasks, []);
});

const messages = ({ lines }) => lines.map(([message]) => message);
// Start the browser of a new task early and wait until it is ready.
async function early(t: TestContext, options?: Setup) {
  const state = setup(t, options);
  state.task.startEarly();
  await eventually(() => messages(state).includes("browser started"));
  return state;
}
const fails = (state) => aborted(state.lease).then(failed);

test("the first operation uses the browser that has started before it", async (t) => {
  const state = await early(t, { profile: "shop" });
  state.at += minute;
  assert.equal((await state.call("status")).browser, "not_started");
  assert.deepEqual(state.pool.list().profiles[0], {
    profile: "shop",
    name: "Shop",
    network: "default",
    lastUsed: null,
    busy: false,
  });
  const { operation, tabs } = await state.execute(state.first);
  assert.deepEqual([operation.phase, tabs.length], ["completed", 1]);
  assert.deepEqual(state.names(), ["start", "run"]);
  assert.deepEqual(state.lines[0], [
    "browser started",
    { kind: "fresh", emptied: false, ms: 0, early: true },
  ]);
  const { lastUsed, busy } = state.pool.list().profiles[0];
  assert.deepEqual([lastUsed, busy], [new Date(state.at).toISOString(), true]);
  // From here on it is a browser like any other.
  await state.until(state.at + 3 * minute);
  const kept = state.names().filter((name) => name !== "hold");
  assert.deepEqual(kept.slice(2), ["close", "snapshot", "stop", "stop"]);
  assert(free(state));
});

test("the first operation waits for a browser that still starts", async (t) => {
  const starts = Promise.withResolvers<void>();
  const state = setup(t, { prepare: () => starts.promise });
  state.task.startEarly();
  // Even before the browser has been taken.
  const running = state.execute(state.first);
  await state.reached("start");
  // The task knows the operation only once it has its digest. On a busy machine
  // that can take longer than the start.
  const limit = performance.now() + 10_000;
  async function status() {
    const reply = await state.call("status", { operation: state.first });
    if (!reply.refused || performance.now() > limit) return reply;
    await turn();
    return status();
  }
  assert.equal((await status()).browser, "running");
  starts.resolve();
  assert.equal((await running).operation.phase, "completed");
  assert.deepEqual(state.names(), ["start", "run"]);
});

test("a browser that nobody uses ends after three minutes without a trace", async (t) => {
  const one = setup(t, { profile: "shop" });
  await one.execute(one.first);
  await one.call("close_session");
  const two = await early(t, { profile: "shop", pool: one.pool });
  await two.until(two.at + 3 * minute - 1);
  assert(!two.names().includes("stop"));
  await two.until(two.at + 1);
  assert.deepEqual(two.names(), ["start", "hold", "hold", "stop"]);
  assert.equal(messages(two).at(-1), "early browser not used");
  assert(free(two));
  // The task goes on as if there had been none, with the same copy.
  assert.equal((await two.execute(two.first)).operation.phase, "completed");
  const copy = { kind: "restore", snapshot: "private-handle" };
  assert.deepEqual(started(two), [copy, copy]);
});

for (const [what, options] of [
  ["any reason", { prepare: failed }],
  ["a saved copy that cannot be used yet", { prepare: () => notYet() }],
  ["a Chrome that ends by itself", {}],
] as [string, Setup][])
  test(`an early browser lost for ${what} costs the task nothing`, async (t) => {
    const state = setup(t, { profile: "shop", ...options });
    state.task.startEarly();
    if (!options.prepare) {
      await eventually(() => messages(state).includes("browser started"));
      state.crash();
    }
    await state.reached("stop");
    const lost = options.prepare ? "early browser not started" : "early browser ended by itself";
    assert.equal(messages(state).at(-1), lost);
    state.faults.prepare = null;
    const { operation, result } = await state.execute(state.first);
    assert.deepEqual([operation.phase, result.loginsLost], ["completed", undefined]);
    assert.equal(started(state).length, 2);
  });

test("a refused early browser changes nothing", async (t) => {
  const one = setup(t);
  const runs = occupy(one);
  one.task.startEarly();
  await Promise.all(one.pending);
  assert.deepEqual([one.log, one.lines], [[], []]);
  assert.deepEqual(await one.execute(one.first), { refused: "too_many_browsers" });
  vacate(one, runs);
  assert.equal((await one.execute(one.first)).operation.phase, "completed");
});

test("a copy that is to be given up waits for the first operation", async (t) => {
  const state = setup(t, { profile: "shop" });
  const { take } = state.pool;
  state.pool.take = (...args) => ({ ...take(...args), snapshot: "bad", optional: true });
  state.task.startEarly();
  await state.reached("stop");
  assert.deepEqual(state.names(), ["stop"]);
  await state.execute(state.first);
  assert.deepEqual(started(state), [{ kind: "restore", snapshot: "bad", optional: true }]);
});

test("closing a task ends its unused browser: that is ready", async (t) => {
  const state = await early(t, { profile: "shop" });
  await state.call("close_session");
  assert.deepEqual(state.names(), ["start", "stop"]);
  assert(free(state));
});

test("closing a task ends its unused browser: that still starts", async (t) => {
  const state = setup(t, { prepare: () => fails(state) });
  state.task.startEarly();
  await state.reached("start");
  await state.call("close_session");
  assert(free(state));
});

test("closing a task ends its unused browser: that has not been taken yet", async (t) => {
  const state = setup(t);
  state.task.startEarly();
  await state.call("close_session");
  assert(!state.names().includes("start"));
  assert(free(state));
});

test("closing a task ends its unused browser: whose end is not certain", async (t) => {
  const state = await early(t, { stop: failed });
  await assert.rejects(state.call("close_session"), /synthetic/u);
  assert(!free(state));
  state.faults.stop = null;
  await state.until(state.at + minute);
  assert(free(state));
});

test("an unused browser gives way to an operation of another task", async (t) => {
  const starts = Promise.withResolvers<void>();
  const one = setup(t, {
    profile: "shop",
    prepare: () => Promise.race([starts.promise, fails(one)]),
  });
  one.task.startEarly();
  await one.reached("start");
  // Not for one that perhaps nobody uses either.
  const two = setup(t, { profile: "shop", pool: one.pool });
  two.task.startEarly();
  await Promise.all(two.pending);
  assert.deepEqual([two.log, one.names()], [[], ["start"]]);
  assert.equal((await two.execute(two.first)).operation.phase, "completed");
  assert.deepEqual(one.names(), ["start", "stop"]);
  assert.equal(messages(one).at(-1), "early browser given up");
  // Now it is in use.
  assert.deepEqual(await one.execute(one.first), {
    refused: "profile_in_use",
    use: "idle",
    freeAt: new Date(two.at + 3 * minute).toISOString(),
  });

  const three = await early(t, { pool: one.pool });
  const runs = occupy(three);
  const four = setup(t, { pool: one.pool });
  assert.equal((await four.execute(four.first)).operation.phase, "completed");
  assert.deepEqual(three.names(), ["start", "stop"]);
  assert.deepEqual(await three.execute(three.first), { refused: "too_many_browsers" });
  vacate(three, runs);
});

test("a browser in use does not give way", async (t) => {
  const state = await early(t);
  await state.execute(state.first);
  await state.task.giveWay();
  assert.deepEqual(state.names(), ["start", "run"]);
});

test("no second browser starts while an unused one might still come up", async (t) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const starts = Promise.withResolvers<void>();
  const state = setup(t, { prepare: () => starts.promise });
  state.task.startEarly();
  await state.reached("start");
  const dropped = state.until(state.at + 3 * minute);
  await eventually(() => messages(state).includes("early browser not used"));
  await turn();
  vi.advanceTimersByTime(minute / 2);
  await dropped;
  async function late() {
    let reply = null;
    state.execute(state.first).then((given) => (reply = given));
    return eventually(() => {
      vi.advanceTimersByTime(1000);
      return reply;
    });
  }
  assert.deepEqual(await late(), { refused: "profile_unavailable" });
  // The start ends while the guest is being stopped.
  state.faults.stop = async () => {
    starts.resolve();
    await turn();
  };
  assert.deepEqual(await late(), { refused: "profile_unavailable" });
  assert.equal((await state.execute(state.first)).operation.phase, "completed");
  assert.equal(started(state).length, 2);
  await state.call("close_session");
  assert(free(state));
});

for (const profile of [null, "shop"])
  test(`an operation right after its browser was given up, with the profile ${profile}`, async (t) => {
    const taking = gate();
    let starts = 0;
    const state = setup(t, {
      profile,
      stop: turn,
      take: () => taking.promise,
      prepare: () => (starts += 1) === 1 && fails(state),
    });
    state.task.startEarly();
    // Both wait until the browser has been taken, and it starts just then.
    const given = state.task.giveWay();
    const running = state.execute(state.first);
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
    taking.resolve();
    await given;
    assert.equal((await running).operation.phase, "completed");
    await state.call("close_session");
    assert(free(state));
  });

test("a browser of an earlier instance gives way too", async (t) => {
  const one = await early(t, { profile: "shop" });
  one.reopen();
  const two = setup(t, { profile: "shop", pool: one.pool });
  assert.equal((await two.execute(two.first)).operation.phase, "completed");
  assert.deepEqual(one.names(), ["start", "stop"]);
});

test("a task whose use got lost does not hide another unused browser", async (t) => {
  const one = await early(t);
  const { use } = one.pool;
  one.pool.use = () => assert.fail("synthetic");
  await one.execute(one.first);
  one.pool.use = use;
  const two = await early(t, { pool: one.pool });
  const runs = occupy(two);
  const three = setup(t, { pool: one.pool });
  assert.equal((await three.execute(three.first)).operation.phase, "completed");
  assert.deepEqual(
    [one.names(), two.names()],
    [
      ["start", "run"],
      ["start", "stop"],
    ],
  );
  vacate(two, runs);
});

test("a new instance stops the unused browser of the last one", async (t) => {
  const state = await early(t);
  state.reopen();
  assert.equal(messages(state).at(-1), "browser left by an earlier instance");
  assert.equal((await state.execute(state.first)).operation.phase, "completed");
  assert.deepEqual(state.names(), ["start", "stop", "start", "run"]);
});
