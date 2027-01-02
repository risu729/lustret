import { setTimeout as sleep } from "node:timers/promises";
import type { Log } from "../mcp/log.ts";
import { type Arguments, newTab, type Tool } from "../mcp/tools.ts";
import { namedAccounts, type Question } from "./accounts.ts";
import { saveIdle } from "./browser-run.ts";
import type { Released, Seen, State, Taken } from "./browsers.ts";
import type { Browser, Guest } from "./container.ts";
import {
  joinDesk,
  type Message,
  movesFiles,
  passes,
  type Sent,
  unhurried,
  watches,
} from "./desk.ts";
import { type TaskFiles, valid } from "./files.ts";
import type { Receipt, Scope } from "./operations.ts";
import { admitIf, Refusal } from "./refusal.ts";
import { siteOf } from "./site.ts";
import type { Acted, Input, Outcome, Screenshot, Stopped, Tab, Tabs } from "./script.ts";
import { type Ending, type Takeover, takeover } from "./takeover.ts";
import { type Admitted, type Launch, temporaryTask } from "./temporary-task.ts";

const minute = 60_000;
// The owner chose three minutes without use. A call can ask for up to 30.
const idleMinutes = 3;
// The owner has to see the agent's message first, and to tell it afterwards.
const personMinutes = 10;
// The alarm checks these. A step that never ends would keep a paid browser
// open.
const startLimit = 2 * minute;
// A saved copy can have to move to another image first.
const restoreLimit = 7 * minute;
const operationLimit = 10 * minute;
const saveLimit = 5 * minute;
// What browser.keep needs at most.
const keepLimit = 2.5 * minute;
// How long a script may take to stop when asked.
const stopLimit = minute / 2;
// Ending the owner's screen and the captures of scripts takes seconds.
const ownerStopLimit = 1.5 * minute;
// A site reset cannot stop. The supervisor ends it within about 65 seconds.
const resetLimit = 1.5 * minute;
// For one call that stops the guest or changes a slot.
const callLimit = minute / 2;
// How long status waits for an operation to end. The public side answers after
// 45 seconds, with or without a reply.
const statusLimit = (2 * minute) / 3;
// For a question whose answer only helps the agent or the owner to go on.
const askLimit = minute / 12;
const listLimit = 100;
// Between two tries to tell the list of all tasks.
const tellPause = minute / 6;
// How long the files stay after the end of the task. A task that nobody ends
// can still go on for a day, so it keeps them one day more.
const hour = 60 * minute;
const day = 24 * hour;

const ignore = () => {};

/** One open page of the owner, or its connection. */
export interface Page {
  send(text: string): void;
  close(reason?: string): void;
}
/** How a task uses its browser, for another one that waits for the same profile. */
export interface Usage {
  use: "running" | "idle" | "ending" | "unknown";
  freeAt: string | null;
}
/** The task that opens, and the saved profile that it uses. */
export interface Opened extends Scope {
  profile: string | null;
}
/** What the tools of an open task can ask of it. */
type OwnTool = Exclude<Tool, "open_session" | "list_profiles">;
type Given<Name extends OwnTool = OwnTool> = Omit<Arguments<Name>, "task">;

interface Options {
  storage: DurableObjectStorage;
  guest: Guest;
  browsers: {
    take(run: string, profile: string | null, task: string | null, early: boolean): Promise<Taken>;
    release(run: string, state: Released): Promise<unknown>;
    use(run: string): Promise<unknown>;
    usage(task: string): Promise<Usage>;
    giveWay(task: string): Promise<unknown>;
    tell(task: string, state: Seen & { version: number }): Promise<unknown>;
  };
  files: Pick<TaskFiles, "list" | "clear" | "upload" | "download">;
  setAlarm: (at: number) => void;
  waitUntil: (work: Promise<unknown>) => void;
  log?: Log;
  clock?: () => number;
  wait?: (time: number, signal?: AbortSignal) => Promise<unknown>;
}
// What the agent gets of a script.
interface Result {
  text: string;
  truncated: boolean;
  screenshots: Screenshot[];
  loginsLost?: true;
}
type Target = Pick<Input, "tab" | "last">;
type Send<Extra extends unknown[] = []> = (
  browser: Browser,
  stopping: AbortSignal,
  ...target: Extra
) => Promise<Outcome | Stopped | Acted>;
interface Operation {
  id: string;
  kind: string;
  script: boolean;
  stopping: AbortController;
  startedAt: number;
  stoppedAt: number | null;
  stopLimit: number;
  owner: Takeover | null;
  work: Promise<unknown>;
}
interface Run {
  lease: AbortController;
  // By the handle that the agent knows.
  tabs: Map<string, Tab>;
  // The numbers of the tabs in which a script without a choice goes on, the first
  // one that is open. There the refs of the last script still count.
  used: number[];
  // The first operation sets both times.
  since: number;
  idleAt: number;
  savingAt: number | null;
  closing: Promise<void> | null;
  // Whether the task ends with this browser.
  last: boolean;
  // Whether this browser has had the page that the owner could open again.
  hadPage: boolean;
  // How the last takeover ended, until something else acts.
  handed: Ending | null;
  launch: Launch;
  startLimit: number;
  operation: Operation | null;
  early?: true;
  // Once its start has begun, and the browser once it is ready.
  start?: Promise<void>;
  browser?: Browser;
  // Whether Chrome has started without the saved copy.
  emptied?: boolean;
  save?: Promise<void>;
  // Whether close_session stops it once it has kept the files.
  leaving?: true;
}
interface Call {
  operation: string;
  repeats?: string | null | undefined;
  keepOpenMinutes?: number | undefined;
  tab?: string | undefined;
  accounts?: string[] | undefined;
  input: unknown[];
  send: Send<[Target]>;
  limit: number;
  owner?: Takeover | null;
}

function browserOf({ browser }: Run) {
  if (!browser) throw new Error("Lost browser");
  return browser;
}

async function sha256(text: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return new Uint8Array(bytes).toHex();
}

function receipt({ operation, next, firstUnknown }: Receipt): Receipt {
  return { operation, next, firstUnknown };
}

async function limited<Value>(call: () => Promise<Value>, limit = callLimit) {
  const late = Promise.withResolvers<never>();
  const timer = setTimeout(() => late.reject(new Error("Late reply")), limit);
  try {
    return await Promise.race([call(), late.promise]);
  } finally {
    clearTimeout(timer);
  }
}

// The Durable Object of one task. It owns an admitted operation until it ends,
// even if the caller has left. A named profile outlives its tasks. The owner's
// browsers object lends it to one of them from the start of its browser until the
// next save.
//
// guest.start calls begin right before Chrome starts, with whether the saved copy
// could not be used. It resolves to a browser
// once Chrome and the relay are ready, and gives it to nobody else. browser.run sends one script exactly once and
// resolves to an outcome within the limits of the public contract. A script
// whose tab has closed is an outcome with failed set. After signal it can
// resolve with stopped set, only if the script has ended and this browser can
// still be used. It rejects when that is uncertain. browser.clear closes the
// tabs of one site, deletes its data and resolves to whether Chrome confirmed
// that as cleared. It cannot be stopped. Every one of them lists the open tabs.
// used of an outcome names the tabs where a script without a choice goes on.
// guest.stop resolves only after a confirmed shutdown, also if no guest was
// running. browser.report looks for files that were completed after a script, and
// browser.keep does so for the last time.
// browsers.usage asks another task how it uses its profile, browsers.giveWay asks
// it to stop a browser that it has not used yet, and browsers.tell gets what the
// owner can see of this one.
// browser.screen is what the owner sees. guest.start gets changed, which it calls
// when the screen comes or goes. browser.open and browser.quiet serve the owner's
// takeover. browser.lastPage resolves to the address that the owner can open again
// after a stop.
// files lists the complete files of the task and deletes them all. setAlarm
// replaces the one alarm of the object, which calls alarm.
// log writes a line to Workers Logs. See mcp/log.ts for what it may get.
export function session({
  storage,
  guest,
  browsers,
  files,
  setAlarm,
  waitUntil,
  log = ignore,
  clock = Date.now,
  wait = (time, signal) => sleep(time, null, { ref: false, signal }),
}: Options) {
  const { sql } = storage;
  // held names the run that the browsers object may count, from before its start
  // until its guest is confirmed stopped. used is 1 once a browser may have
  // changed the named profile. copy is its new saved copy. clean is when to
  // delete the files and every record. It is empty while a browser may run.
  sql.exec(`CREATE TABLE IF NOT EXISTS session (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    owner TEXT NOT NULL, task TEXT NOT NULL, authorization TEXT NOT NULL,
    profile TEXT, held TEXT, used INTEGER NOT NULL, copy TEXT, clean INTEGER
  )`);
  // What the last script that asked for a person said, on which page and when.
  sql.exec(`CREATE TABLE IF NOT EXISTS request (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1), message TEXT, address TEXT,
    at INTEGER NOT NULL
  )`);
  // The page that was open when the browser stopped, until the agent acts again.
  sql.exec(`CREATE TABLE IF NOT EXISTS last_page (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1), address TEXT NOT NULL
  )`);
  // An earlier version kept that in another table without the time.
  if (sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'takeover'").toArray().length)
    sql.exec("INSERT OR IGNORE INTO request SELECT 1, message, address, ? FROM takeover", clock());
  // The scripts that the browsers object has not counted yet, and how long they ran.
  sql.exec(`CREATE TABLE IF NOT EXISTS scripts (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1), number INTEGER NOT NULL,
    time INTEGER NOT NULL
  )`);
  const named = namedAccounts(sql, clock);
  const coordinator = temporaryTask(storage, clock);
  if (sql.exec("SELECT 1 FROM session WHERE held IS NOT NULL").toArray().length)
    log("browser left by an earlier instance", { error: true });
  // The browser of this instance. A new instance cannot take over an old one.
  let run: Run | null = null;
  // One that has been started for the first operation, before that is known. It
  // becomes run then. Until then nothing has happened in it, so it ends without a
  // trace, and the owner does not see the task.
  let early: Run | null = null;
  // A start that has not settled can still bring a container up.
  let starting = false;
  let lastStart: Promise<void> | null = null;
  // The result of the last script, for a caller that no longer got the reply. It
  // is stored nowhere, and the next operation replaces it.
  let kept: { id: string; result: Result } | null = null;
  // The last call that the saved copy could not serve yet, and whether the
  // browsers object still has to hear of that.
  let postponed: string | null = null;
  let missed = false;
  // Whether the agent still has to hear that the profile has lost its logins. An
  // earlier instance did not leave that behind.
  let untold: boolean | null = null;
  const keptFor = (id: string) => (kept?.id === id ? kept.result : null);
  // The records are gone, and their tables with them.
  let cleaned = false;
  // The open pages of the owner, with what each one shows.
  const pages = new Map<Page, { text: string | null; note: Ending | null }>();
  let announced = false;
  // Tell every page, after the change that is being made.
  function announce() {
    if (announced) return;
    announced = true;
    queueMicrotask(() => {
      announced = false;
      tell();
      for (const page of pages.keys()) show(page);
    });
  }
  // What the list of all tasks has last got of this one.
  let told: { text: string | null; version: number } = { text: null, version: 0 };
  // The list is only a way to find this task, so nothing waits for it.
  function tell() {
    const seen = overview();
    const text = JSON.stringify(seen);
    if (!seen || text === told.text) return;
    const { task, ...state } = seen;
    const version = Math.max(clock(), told.version + 1);
    told = { text, version };
    async function send(left: number): Promise<void> {
      if (told.version !== version) return;
      try {
        await limited(() => browsers.tell(task, { version, ...state }));
      } catch {
        // Nothing may change in this task for a day.
        if (left > 0) return wait(tellPause).then(() => send(left - 1));
        if (told.version === version) told.text = null;
      }
    }
    waitUntil(send(3));
  }

  function read() {
    admitIf(!cleaned, "no_task");
    const [row] = sql
      .exec<Record<keyof Scope, string> & Record<"profile", string | null>>(
        "SELECT owner, task, authorization, profile FROM session",
      )
      .toArray();
    admitIf(row, "no_task");
    return { ...row };
  }
  // End a task whose browser belonged to an earlier instance.
  function current() {
    const scope = read();
    if (!run) coordinator.restarted(scope);
    return scope;
  }
  // A login that Pateat runs keeps the browser open, for a limited time, and then
  // long enough for the agent to see how it ended.
  function stayOpen() {
    if (run && named.signsIn()) run.idleAt = Math.max(run.idleAt, clock() + idleMinutes * minute);
  }
  function schedule() {
    announce();
    if (!run) return;
    stayOpen();
    const next = clock() + minute;
    let due = run.idleAt;
    if (run.savingAt !== null) due = next;
    else if (run.operation)
      due = run.browser ? (run.operation.stoppedAt ?? next) + run.operation.stopLimit : next;
    setAlarm(Math.min(next, due));
  }

  // Take a browser, admit a first script and stop the guest one at a time.
  let tail = Promise.resolve();
  function exclusive<Value>(action: () => Value | Promise<Value>) {
    const result = tail.then(action);
    tail = result.then(ignore, ignore);
    return result;
  }
  // The guest stays recorded, and an alarm stays set, until both steps are
  // confirmed. Repeating them is safe.
  const stop = () => limited(() => guest.stop());
  async function stopGuest() {
    try {
      await release();
    } catch (error) {
      log("browser not stopped", { error });
      throw error;
    }
  }
  async function release() {
    const [row] = sql
      .exec<Record<"held" | "copy", string | null> & Record<"used", number>>(
        "SELECT held, used, copy FROM session",
      )
      .toArray();
    if (run || early || !row) return;
    const { held } = row;
    if (held === null) return rest();
    setAlarm(clock() + minute);
    const late = starting;
    await stop();
    // Stop it again when the start has settled, or at the next alarm.
    if (late) return;
    const [scripts = { number: 0, time: 0 }] = sql
      .exec<{ number: number; time: number }>("SELECT number, time FROM scripts")
      .toArray();
    const heard = untold === null ? null : !untold;
    const state = { used: row.used === 1, snapshot: row.copy, scripts, missed, heard };
    await limited(() => browsers.release(held, state));
    missed = false;
    untold = null;
    sql.exec("UPDATE session SET held = NULL, used = 0, copy = NULL");
    sql.exec("DELETE FROM scripts");
    rest();
    announce();
  }
  // Without a browser the only thing left to do is to clean up.
  function rest(lifetime: number | null = null) {
    if (lifetime !== null) sql.exec("UPDATE session SET clean = ?", clock() + lifetime);
    else sql.exec("UPDATE session SET clean = ? WHERE clean IS NULL", clock() + day);
    const { clean } = sql.exec<{ clean: number }>("SELECT clean FROM session").one();
    setAlarm(clean);
  }
  async function cleanUp() {
    const [row] = sql
      .exec<{ held: string | null; clean: number | null }>("SELECT held, clean FROM session")
      .toArray();
    if (run || !row || row.held !== null) return;
    // Without a time nothing waits for the files any more.
    if (row.clean !== null && clock() < row.clean) return;
    // The bucket deletes a limited number at once. Come back for the others.
    setAlarm(clock() + minute);
    if (!(await files.clear())) return;
    // An upload was announced in the meantime.
    if (sql.exec("SELECT 1 FROM session WHERE clean > ?", clock()).toArray().length) return;
    await storage.deleteAll();
    cleaned = true;
    announce();
  }

  // Nothing is known about this browser any more, so the task ends with it.
  async function abandon(lost: Run) {
    if (run === lost) run = null;
    kept = null;
    lost.lease.abort();
    coordinator.end(read());
    announce();
    // On failure the alarm tries again.
    await exclusive(stopGuest).catch(ignore);
  }

  function label(owned: Run, tabs: Tabs) {
    // A handle names a tab of this browser only. Chrome can use the same
    // number again after a restart.
    const known = new Map([...owned.tabs].map(([handle, { id }]) => [id, handle]));
    owned.tabs = new Map(
      tabs.slice(0, listLimit).map((tab) => [known.get(tab.id) ?? crypto.randomUUID(), tab]),
    );
  }
  const openTabs = () =>
    [...(run?.tabs ?? [])].map(([tab, { id, title }]) => {
      const signIn = named.signIn(id);
      return signIn ? { tab, title, signIn } : { tab, title };
    });

  // What the owner's pages show of that, without the names of the accounts. A login
  // that runs needs nobody, unless it has a reason.
  function signIns() {
    const found = openTabs().flatMap(({ signIn }) => {
      if (!signIn) return [];
      const { site, state } = signIn;
      const reason = "reason" in signIn ? signIn.reason : null;
      return state !== "running" || reason ? [{ site, state, reason }] : [];
    });
    return found.length ? { signIns: found } : {};
  }

  // The named profile keeps its saved copy until something is sent to the browser.
  // It also does until the agent knows that the copy could not be used, or until
  // something else than a script acts in the empty browser.
  const use = () => sql.exec("UPDATE session SET used = 1");

  // Take one of the owner's browsers, with the newest copy of a named profile. Call
  // this in exclusive, and only without a browser. ahead is for one that nothing
  // uses yet. Such a browser of another task gives way to every other call.
  async function hold({ profile, task }: Opened, ahead = false) {
    // Before the call, so that a crash after this line gives it back.
    setAlarm(clock() + minute);
    const held = crypto.randomUUID();
    sql.exec("UPDATE session SET held = ?", held);
    const ask = () => limited(() => browsers.take(held, profile, task, ahead));
    let taken = await ask();
    // Another task may use its browser by now.
    for (const other of ahead || !taken.refused ? [] : (taken.unused ?? [])) {
      // oxlint-disable-next-line no-await-in-loop -- Stop no more than needed.
      await limited(() => browsers.giveWay(other)).catch(ignore);
      // oxlint-disable-next-line no-await-in-loop
      taken = await ask();
      if (!taken.refused) break;
    }
    if (taken.refused) sql.exec("UPDATE session SET held = NULL");
    return taken;
  }
  // unnamed is the launch of a task without a named profile.
  function newRun(
    { profile }: Opened,
    { lost = false, snapshot, optional }: Extract<Taken, { snapshot: unknown }>,
    unnamed: Launch = { kind: "fresh" },
  ): Run {
    untold = lost;
    const saved: Launch =
      snapshot === null
        ? { kind: "fresh" }
        : { kind: "restore", snapshot, ...(optional && { optional }) };
    const launch = profile === null ? unnamed : saved;
    return {
      lease: new AbortController(),
      tabs: new Map(),
      used: [],
      since: 0,
      idleAt: 0,
      savingAt: null,
      closing: null,
      last: false,
      hadPage: false,
      handed: null,
      operation: null,
      launch,
      startLimit: launch.kind === "restore" ? restoreLimit : startLimit,
    };
  }

  // Start the browser of a run, which may still be early when it is ready.
  async function boot(owned: Run) {
    const { launch } = owned;
    const { signal: lease } = owned.lease;
    const optional = launch.kind === "restore" && launch.optional;
    function begin(emptied = false) {
      lease.throwIfAborted();
      owned.emptied = emptied;
      if (emptied) untold = true;
      // A copy that was given up does not get another try if Chrome fails with it.
      if (!emptied && optional) use();
      return storage.sync();
    }
    function changed() {
      if (owned.browser?.screen.failed()) owned.operation?.owner?.fail();
      announce();
    }
    starting = true;
    const startedAt = clock();
    try {
      owned.browser = await guest.start({ launch, lease, waitUntil, begin, changed });
    } finally {
      starting = false;
    }
    const { browser, emptied } = owned;
    const ms = clock() - startedAt;
    log("browser started", { kind: launch.kind, emptied, ms, ...(owned.early && { early: true }) });
    announce();
    function lost() {
      if (early === owned) return drop("early browser ended by itself", { error: true });
      if (run !== owned || owned.savingAt !== null) return null;
      log("browser ended by itself", { error: true });
      return abandon(owned);
    }
    waitUntil(browser.ended.then(lost));
  }

  // The first operation usually comes seconds after the task was opened. Whatever
  // goes wrong here, that operation then starts its browser itself.
  async function prepareEarly() {
    const scope = current();
    const taken = await hold(scope, true);
    if (taken.refused) return;
    // The task can have ended during that wait.
    coordinator.status(scope);
    // This copy has failed several times. Its next try gives it up, which is not for
    // a browser that perhaps nobody uses.
    if (taken.optional) {
      await stopGuest();
      return;
    }
    const idleAt = clock() + idleMinutes * minute;
    const owned: Run = { ...newRun(scope, taken), early: true, idleAt };
    early = owned;
    async function failed(error: unknown) {
      if (early === owned) await drop("early browser not started", { error });
    }
    waitUntil(launchRun(owned).catch(failed));
  }
  function launchRun(owned: Run) {
    const start = boot(owned);
    lastStart = start;
    owned.start = start;
    return start;
  }
  // Give the last browser back. A stop is final only once nothing can start the
  // guest any more.
  async function vacate() {
    await limited(async () => lastStart).catch(ignore);
    await stopGuest();
  }
  // Stop the early browser. An operation that comes now waits for that.
  function drop(message: string, more: Parameters<Log>[1] = {}) {
    const unused = early;
    early = null;
    log(message, more);
    unused?.lease.abort();
    setAlarm(clock() + minute);
    return exclusive(vacate).catch(ignore);
  }

  async function perform(
    owned: Run,
    operation: Operation,
    scope: Opened,
    { launch, profile }: Admitted,
    send: Send,
    idleLimit: number,
  ) {
    const { id, kind, startedAt, script, owner, stopping } = operation;
    const { signal: lease } = owned.lease;
    // In the same turn as the ledger, so that no other operation comes between.
    function finish(state: Receipt, result: Result | null, idle = idleLimit) {
      const { phase, failed, personNeeded } = state.operation ?? {};
      const ms = clock() - startedAt;
      log("operation ended", { operation: id, kind, ms, phase, failed, personNeeded });
      owned.operation = null;
      owned.since = clock();
      owned.idleAt = owned.since + idle;
      schedule();
      return { ...receipt(state), tabs: openTabs(), files: files.list(), result };
    }
    if (launch) await (owned.start ?? launchRun(owned));
    const { revision: admitted = 0 } = profile;
    // Nothing was sent, so this cancels the operation. A restored profile is
    // not ready before its first operation, so there it also ends the task.
    if (stopping.signal.aborted) return finish(coordinator.interrupted(scope, id, admitted), null);
    if (!owned.emptied || !script) use();
    // The agent goes on somewhere else, or deletes what that site has kept.
    if (!owner) sql.exec("DELETE FROM last_page");
    const { revision } = coordinator.dispatch(scope, id, admitted).profile;
    const gone = Promise.withResolvers<never>();
    const leave = () => gone.reject(new Error("Lost browser"));
    lease.addEventListener("abort", leave, { once: true });
    // A crash must not forget a dispatch that has reached the browser.
    let sentAt: number | null = null;
    const work = storage.sync().then(() => {
      lease.throwIfAborted();
      sentAt = clock();
      return send(browserOf(owned), stopping.signal);
    });
    const outcome = await Promise.race([gone.promise, work]).finally(() => {
      lease.removeEventListener("abort", leave);
      if (script && sentAt !== null)
        sql.exec(
          `INSERT INTO scripts VALUES (1, 1, ?)
           ON CONFLICT (singleton) DO UPDATE SET number = number + 1, time = time + excluded.time`,
          clock() - sentAt,
        );
    });
    lease.throwIfAborted();
    // The task was closed, and only keeps its files now.
    if (run !== owned) throw new Error("Lost browser");
    label(owned, outcome.tabs);
    owned.used = outcome.used ?? owned.used;
    if (outcome.stopped) return finish(coordinator.interrupted(scope, id, revision), null);
    const { failed, personNeeded, message, address = null } = outcome;
    const ended = coordinator.complete(scope, id, { failed, personNeeded });
    if (message !== undefined) {
      sql.exec("INSERT OR REPLACE INTO request VALUES (1, ?, ?, ?)", message, address, clock());
      owned.hadPage = true;
    }
    // An owner who did nothing has seen the request already.
    const waits = personNeeded && !owner;
    const idle = waits ? Math.max(idleLimit, personMinutes * minute) : idleLimit;
    if (outcome.text === undefined) return finish(ended, null, idle);
    const { text, truncated, screenshots } = outcome;
    const result: Result = { text, truncated, screenshots, ...(untold && { loginsLost: true }) };
    if (owned.emptied) use();
    owned.emptied = false;
    untold = false;
    kept = { id, result };
    return finish(ended, result, idle);
  }

  // The saved copy could not be used this time. Nothing ran, so both the copy and
  // the task are as before the call.
  async function postpone(owned: Run, id: string, scope: Opened, admitted: Admitted) {
    coordinator.postpone(scope, id, admitted);
    postponed = id;
    missed = true;
    sql.exec("UPDATE session SET clean = ?", clock() + 2 * day);
    run = null;
    owned.lease.abort();
    announce();
    await exclusive(stopGuest).catch(ignore);
    return true;
  }

  async function own(
    owned: Run,
    running: Operation,
    scope: Opened,
    admitted: Admitted,
    send: Send,
    idleLimit: number,
  ) {
    const { id: operation, kind, startedAt } = running;
    try {
      return await perform(owned, running, scope, admitted, send, idleLimit);
    } catch (error) {
      // Otherwise the alarm or the end of the browser was first, which has a line of
      // its own, or the task was closed.
      const cause = run === owned ? { error } : {};
      const message = owned.browser ? "operation lost" : "browser not started";
      log(message, { operation, kind, ms: clock() - startedAt, ...cause });
      const unavailable = error instanceof Refusal && error.reason === "logins_unavailable";
      if (unavailable && run === owned && !owned.closing) {
        const waits = await postpone(owned, operation, scope, admitted).catch(() => false);
        if (waits) throw error;
      }
      // close_session stops this browser once it has kept the files.
      if (!owned.leaving) await abandon(owned);
      throw new Refusal("no_task");
    }
  }

  // Only for the lists, so nothing waits for it.
  function reportUse() {
    const { held } = sql.exec<{ held: string }>("SELECT held FROM session").one();
    waitUntil(limited(() => browsers.use(held)).catch(ignore));
  }

  // input is everything that decides what the operation does to a site. accounts
  // are the vault items to use from now on, if the agent names them. send
  // gets the browser, a signal to stop and the numbers of the tabs. limit is
  // how long it may go on after that signal.
  // owner is the takeover, if the owner acts instead of a script.
  async function admit({
    operation,
    repeats = null,
    keepOpenMinutes,
    tab,
    accounts,
    input,
    send,
    limit,
    owner = null,
  }: Call) {
    const digest = await sha256(JSON.stringify(input));
    type Ended = Awaited<ReturnType<typeof own>>;
    type Admission = { reply: Ended } | { outcome: Promise<Ended> };
    const admission = await exclusive(async (): Promise<Admission> => {
      const scope = current();
      admitIf(!run?.closing, "no_task");
      // The agent still has the ID that the takeover used.
      admitIf(!run?.operation?.owner || run.operation.id !== operation, "owner_in_control");
      // Everything else is a replay or a refusal and needs no browser.
      let taken: Extract<Taken, { snapshot: unknown }> | null = null;
      const wanted = coordinator.status(scope).next === operation;
      if (wanted) admitIf(tab === undefined || tab === newTab || run?.tabs.has(tab), "no_tab");
      if (wanted && !run && !early) {
        await vacate().catch(() => {
          throw new Refusal("profile_unavailable");
        });
        // The next one would overwrite this, and then nobody could give it back.
        const { held } = sql.exec<{ held: string | null }>("SELECT held FROM session").one();
        admitIf(held === null, "profile_unavailable");
        const answer = await hold(scope);
        if (answer.refused) throw new Refusal(answer.refused, { holder: answer.holder });
        taken = answer;
      }
      let admitted: Admitted & Receipt & { accepted: boolean };
      try {
        // This also refuses a task that ended during the waits above.
        admitted = coordinator.admit(scope, operation, digest, repeats);
      } catch (error) {
        await stopGuest().catch(ignore);
        throw error;
      }
      if (!admitted.accepted)
        return {
          reply: {
            ...receipt(admitted),
            tabs: openTabs(),
            files: files.list(),
            result: keptFor(operation),
          },
        };
      // No wait between admission and these lines.
      kept = null;
      postponed = null;
      // What the pages say of an earlier takeover is out of date.
      for (const shown of pages.values()) shown.note = null;
      if (run) run.handed = null;
      if (accounts) named.name(accounts);
      if (admitted.launch) {
        named.forget();
        if (!early && !taken) throw new Error("Unavailable browser");
        run = early ?? (taken && newRun(scope, taken, admitted.launch));
        if (early) reportUse();
        early = null;
        sql.exec("UPDATE session SET clean = NULL");
      }
      if (!run) throw new Error("Unavailable browser");
      run.since = clock();
      const running: Operation = {
        id: operation,
        kind: String(input[0]),
        script: input[0] === "execute",
        stopping: new AbortController(),
        startedAt: run.since,
        stoppedAt: null,
        stopLimit: limit,
        owner,
        work: Promise.resolve(),
      };
      run.operation = running;
      const chosen = tab === undefined ? null : (run.tabs.get(tab)?.id ?? null);
      const target = { tab: chosen, last: tab === undefined ? run.used : [] };
      const work = own(
        run,
        running,
        scope,
        admitted,
        (browser, stopping) => send(browser, stopping, target),
        (keepOpenMinutes ?? idleMinutes) * minute,
      );
      running.work = work.catch(ignore);
      waitUntil(running.work);
      schedule();
      return { outcome: work };
    });
    return "reply" in admission ? admission.reply : admission.outcome;
  }

  // Only a help for the owner, so the save goes on without it.
  async function keepPage(browser: Browser) {
    const address = await limited(() => browser.lastPage(), askLimit).catch(() => null);
    // An owner who has not opened the page again can still do that later.
    if (address) sql.exec("INSERT OR REPLACE INTO last_page VALUES (1, ?)", address);
  }
  async function stopIdle(owned: Run, scope: Opened, savingAt: number) {
    // No operation can start any more when this is called.
    async function close() {
      const browser = browserOf(owned);
      if (!owned.last) await keepPage(browser);
      await browser.close();
    }
    try {
      const { revision = 0 } = coordinator.status(scope).profile;
      const { lease } = owned;
      // One turn without a wait writes both records, or neither.
      function saved(...args: Parameters<typeof coordinator.saved>) {
        const state = coordinator.saved(...args);
        if (scope.profile !== null) sql.exec("UPDATE session SET copy = ?", args[2]);
        // A first call that was cancelled has sent nothing.
        if (!owned.emptied) use();
        return state;
      }
      await saveIdle({
        task: { ...coordinator, saved },
        scope,
        revision,
        lease: lease.signal,
        browser: { close },
        guest: { snapshot: () => guest.snapshot(), stop },
      });
      if (owned.closing) coordinator.end(scope);
      else sql.exec("UPDATE session SET clean = ?", clock() + 2 * day);
      log("browser saved", { ms: clock() - savingAt });
    } catch (error) {
      log("browser not saved", { ms: clock() - savingAt, error });
      // Without a confirmed save the task has ended.
      coordinator.end(scope);
    }
    if (run === owned) run = null;
    announce();
    // On failure the alarm tries again.
    await exclusive(stopGuest).catch(ignore);
  }
  function requestStop(operation: Operation) {
    operation.stoppedAt ??= clock();
    operation.stopping.abort();
  }
  function save(owned: Run) {
    const savingAt = clock();
    owned.savingAt = savingAt;
    announce();
    owned.save = stopIdle(owned, read(), savingAt);
    waitUntil(owned.save);
  }
  // Closing must not lose the logins of a named profile. The alarm still limits
  // each step.
  async function closeNamed(owned: Run) {
    owned.last = true;
    const { operation } = owned;
    if (operation) {
      requestStop(operation);
      schedule();
      await operation.work;
    }
    if (run !== owned) return;
    if (owned.savingAt === null) {
      save(owned);
      schedule();
    }
    await owned.save;
  }

  // A browser without a named profile has nothing else to save. A large download can
  // still be on its way to the bucket.
  async function keepFiles(owned: Run) {
    owned.leaving = true;
    const { operation } = owned;
    if (operation) {
      requestStop(operation);
      // It can still complete a file.
      await limited(() => operation.work, operation.stopLimit).catch(ignore);
    }
    await limited(async () => browserOf(owned).keep(), keepLimit).catch(ignore);
    owned.lease.abort();
  }

  const tools: { [name in OwnTool]: (args: Given<name>) => Promise<unknown> } = {
    execute: ({ script, tab, accounts, humanInput = false, ...args }) =>
      admit({
        ...args,
        tab,
        accounts,
        // humanInput changes how the script acts and not what it does, so a repeat
        // with it still has to name an operation whose outcome is unknown.
        input: ["execute", script, tab ?? null, ...(accounts ? [accounts] : [])],
        limit: stopLimit,
        send: (browser, stopping, target) =>
          browser.run({ script, humanInput, ...target }, stopping),
      }),
    async clear_site_data({ site, confirm, ...args }) {
      current();
      const found = siteOf(site);
      admitIf(found, "bad_site");
      const { domain, unicode } = found;
      if (confirm === undefined) return { confirm: domain, unicode };
      admitIf(confirm === domain, "not_confirmed");
      const state = await admit({
        ...args,
        input: ["clear_site_data", domain],
        limit: resetLimit,
        async send(browser) {
          const { cleared, tabs } = await browser.clear(domain);
          return { failed: !cleared, personNeeded: false, tabs };
        },
      });
      return { domain, ...receipt(state) };
    },
    async status({ operation }) {
      current();
      const running = run?.operation;
      // An agent that asks again and again hears late that its script has ended. A
      // takeover ends when the owner says so, and the agent must not wait for that.
      const awaited = running && !running.owner && (operation ?? running.id) === running.id;
      if (awaited) {
        const ended = new AbortController();
        await Promise.race([running.work, wait(statusLimit, ended.signal)]);
        ended.abort();
      } else if (run?.browser && !running && run.savingAt === null) await run.browser.report();
      const state = coordinator.status(current(), operation);
      const { phase } = state.profile;
      const browser =
        phase === "new" ? "not_started" : run && run.savingAt === null ? "running" : "stopped";
      return {
        ...receipt(state),
        browser,
        tabs: browser === "running" ? openTabs() : [],
        files: files.list(),
        ...(operation && { result: keptFor(operation) }),
      };
    },
    async cancel({ operation }) {
      const scope = current();
      coordinator.status(scope, operation);
      const running = run?.operation;
      admitIf(running && running.id === operation, "not_running");
      admitIf(!running.owner, "owner_in_control");
      requestStop(running);
      schedule();
      await running.work;
      return receipt(coordinator.status(scope, operation));
    },
    async create_upload({ name, bytes }) {
      current();
      admitIf(valid(name), "bad_name");
      // The file must not arrive after the others are deleted. This is NULL while
      // a browser may run, and stays so.
      sql.exec("UPDATE session SET clean = MAX(clean, ?)", clock() + hour);
      const upload = await files.upload({ name, bytes });
      admitIf(upload, "no_space");
      return upload;
    },
    // Also after the end of the task, until its files are deleted.
    async create_download({ file }) {
      admitIf(!cleaned && sql.exec("SELECT 1 FROM session").toArray().length, "no_task");
      const download = await files.download(file);
      admitIf(download, "no_file");
      return download;
    },
    async close_session() {
      const scope = read();
      if (run && scope.profile !== null) {
        run.closing ??= closeNamed(run);
        waitUntil(run.closing);
        await run.closing;
      }
      coordinator.end(scope);
      const closed = run;
      run = null;
      kept = null;
      announce();
      const keeps = closed?.browser && closed.savingAt === null;
      if (!keeps) closed?.lease.abort();
      const left = keeps ? keepFiles(closed) : null;
      sql.exec("UPDATE session SET clean = NULL");
      if (early) await drop("early browser not used");
      // This fails if the browser might still run. The alarm cannot stop it before its
      // files are kept.
      const ended = exclusive(async () => {
        await left;
        await stopGuest();
      });
      waitUntil(ended.catch(ignore));
      await ended;
      return { closed: true };
    },
  };

  // What the refused task learns about the other one. No answer is no reason to
  // fail, and the profile may be free or taken again by the time it arrives.
  // A run from before tasks were recorded has no holder to ask.
  async function usageOf(holder?: string | null): Promise<Usage> {
    const unknown: Usage = { use: "unknown", freeAt: null };
    if (!holder) return unknown;
    try {
      return await limited(() => browsers.usage(holder), askLimit);
    } catch {
      return unknown;
    }
  }

  function asked() {
    const [row] = sql
      .exec<Record<"message" | "address", string | null> & Record<"at", number>>(
        "SELECT message, address, at FROM request",
      )
      .toArray();
    return row ?? { message: "", address: null, at: null };
  }
  // The page that a stopped browser has lost.
  function lostPage(asks: boolean) {
    const [row] = sql.exec<{ address: string }>("SELECT address FROM last_page").toArray();
    return (asks ? asked().address : null) ?? row?.address ?? null;
  }

  // The takeover that a page can join. pending is one that still waits for its
  // browser.
  let pending: Takeover | null = null;
  function control() {
    const owner = run?.operation?.owner ?? pending;
    return owner?.over() ? null : owner;
  }
  function browserState() {
    if (!run) return pending ? "starting" : "stopped";
    if (run.closing || run.savingAt !== null) return "saving";
    return run.browser ? "running" : "starting";
  }
  // When the browser stops if nobody uses it before. Nobody knows that yet while an
  // operation or a login of Pateat runs.
  function endsAt() {
    const used = run?.operation || control() || named.signsIn();
    return run && browserState() === "running" && !used ? run.idleAt : null;
  }
  // What goes on in this task, or null if it is over.
  function view() {
    let state;
    try {
      state = coordinator.status(current());
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      return null;
    }
    const owner = control();
    const operation = run?.operation;
    // An operation of the owner that is over only waits for its end.
    const working = operation ? !operation.owner : false;
    const asks = owner ? owner.asked : !working && state.operation?.personNeeded === true;
    return { state, owner, operation, working, asks };
  }
  // The scope outlives the records, so that the list can lose this task.
  let known: { task: string; profile: string | null } | null = null;
  function overview() {
    if (!cleaned)
      [known = null] = sql
        .exec<Record<"task", string> & Record<"profile", string | null>>(
          "SELECT task, profile FROM session",
        )
        .toArray();
    if (!known) return null;
    const seen = view();
    const { task, profile } = known;
    const running = run !== null;
    let state: State = running ? "idle" : null;
    let since = run?.since ?? null;
    let until = endsAt();
    if (seen?.owner && !seen.owner.state().ready) state = "starting";
    else if (seen?.owner) {
      state = "owner";
      if (seen.owner.away()) {
        state = "away";
        until = seen.owner.ending();
      }
    } else if (running && browserState() === "saving") state = "saving";
    else if (seen?.working) state = "working";
    else if (seen?.asks) {
      state = "asking";
      since = asked().at;
    } else if (!running && seen?.state.profile.phase === "idle")
      // Nothing goes on, but until then the owner can start the browser again.
      until = seen.state.profile.expiresAt;
    return { task, profile, state: seen && state, running, since, until };
  }
  // Everything that a page of the owner shows. note says how the last takeover
  // of this page ended, or why it could not start. since is when the last script
  // or the time after it began.
  function describe(page: Page) {
    const seen = view();
    if (!seen) return { over: true, note: pages.get(page)?.note };
    const { state, owner, operation, working, asks } = seen;
    const browser = browserState();
    const lost = browser === "stopped" ? lostPage(asks) : null;
    return {
      profile: read().profile,
      browser,
      // A script of the agent runs.
      working,
      since: run?.since ?? null,
      until: endsAt(),
      request: asks ? { message: asked().message } : null,
      // The owner acts only between two scripts.
      startable: !owner && !operation && state.next !== null,
      control: owner && (owner.holds(page) ? "you" : owner.away() ? "away" : "other"),
      ...(owner?.holds(page) && { hands: owner.state() }),
      screen: run?.browser?.screen.number() ?? null,
      note: pages.get(page)?.note ?? run?.handed ?? null,
      ...(lost && { lost }),
      ...signIns(),
    };
  }
  function show(page: Page) {
    const shown = pages.get(page);
    const text = JSON.stringify(describe(page));
    if (!shown || shown.text === text) return;
    shown.text = text;
    page.send(text);
  }
  function note(page: Page, text: Ending | null) {
    const shown = pages.get(page);
    if (shown) shown.note = text;
    announce();
  }

  // Other pages, and one that opens later, show the end of a takeover too.
  function handBack(page: Page | null, reason: Ending) {
    if (run && (reason === "returned" || reason === "late" || reason === "lost"))
      run.handed = reason;
    if (page) note(page, reason);
  }

  // The owner stops the browser. Its logins are saved, and the task goes on with
  // the next call. A script has to end first.
  function halt() {
    const owned = run;
    if (!owned || (owned.operation && !owned.operation.owner)) return;
    control()?.finish("stopped");
    async function rested(halted: Run) {
      await halted.operation?.work;
      if (run !== halted || halted.operation || halted.closing || halted.savingAt !== null) return;
      save(halted);
      schedule();
    }
    waitUntil(rested(owned));
  }

  async function take(page: Page) {
    const { next: operation, operation: last } = coordinator.status(current());
    if (operation === null) return;
    const asks = last?.personNeeded === true;
    const owner = takeover({
      clock,
      changed: announce,
      finished: handBack,
      asked: asks,
      address: run?.hadPage ? null : lostPage(asks),
    });
    pending = owner;
    if (run) run.handed = null;
    try {
      owner.attach(page);
      await admit({
        operation,
        // Two takeovers are never the same operation.
        input: ["takeover", crypto.randomUUID()],
        limit: ownerStopLimit,
        owner,
        send(browser, stopping) {
          pending = null;
          return owner.run(browser, stopping);
        },
      });
      // Closing the task before the browser was ready never reached the line above.
      owner.finish("closed");
    } catch (error) {
      const refusal = error instanceof Refusal ? error : null;
      const refused = refusal?.reason ?? "unavailable";
      log("takeover refused", refusal ? { reason: refused } : { error });
      const usage = refused === "profile_in_use" ? await usageOf(refusal?.holder) : {};
      // A script of the agent was faster, and the page shows it.
      const raced = refused === "busy" || refused === "stale_operation";
      owner.finish(raced ? "raced" : { refused, ...usage });
    } finally {
      if (pending === owner) pending = null;
      announce();
    }
  }

  return {
    // One open page of the owner, whose connection can send a text and close.
    // Opening it changes nothing in the task. A page that has acted and lost its
    // connection names its hand to go on, unless another page acts by now.
    connect(page: Page, hand: string | null = null) {
      pages.set(page, { text: null, note: null });
      if (hand) control()?.resume(page, hand);
      // The list can have missed this task.
      announce();
      show(page);
      return {
        // Without a browser there is nothing to see.
        needed: () => run !== null || pending !== null,
        left() {
          pages.delete(page);
          control()?.detach(page);
        },
        hear(text: string) {
          const owner = control();
          if (text === '{"start":true}') {
            note(page, null);
            if (owner) return owner.attach(page);
            const shown = describe(page);
            if ("startable" in shown && shown.startable) waitUntil(take(page));
          } else if (text === '{"stop":true}') halt();
          else if (!owner?.holds(page)) return;
          else if (text === '{"return":true}') owner.finish("returned");
          else if (text === '{"open":true}') {
            if (owner.open() && run) run.hadPage = true;
          }
        },
      };
    },
    stop: halt,
    // What a page of the owner asks of Selkies in the browser, to look or to act.
    // The public side has checked the login, which ends at until.
    // hand is the one of the page that acts, and null to look. sent has the
    // method, the headers and the body of a request about files.
    async desk(
      path: string,
      {
        hand,
        upgrade,
        until,
        sent,
      }: { hand: string | null; upgrade: boolean; until: number; sent: Sent },
    ) {
      const screen = run?.browser?.screen.current();
      const act = hand !== null;
      const joined = act ? control()?.join(hand) : null;
      if (!screen || (act && !joined)) return null;
      if (!upgrade) {
        if (!movesFiles(path)) return screen.ask(path);
        if (!joined) return null;
        // A long transfer must not count as an owner who has gone.
        const { closing, used } = joined;
        const taken = joined.moves({
          acts: sent.method !== "GET",
          sends: path.endsWith("/upload"),
        });
        const moved = path.endsWith("/upload") ? unhurried(sent) : sent;
        const { status, body } = await screen
          .ask(path, { ...moved, act, signal: closing })
          .finally(taken);
        const watch = new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            used();
            controller.enqueue(chunk);
          },
        });
        return new Response(body?.pipeThrough(watch), { status });
      }
      const headers = { Upgrade: "websocket" };
      const { status, webSocket } = await screen.ask(path, { act, headers });
      if (!webSocket) return new Response(null, { status: status === 101 ? 502 : status });
      const ends = [screen.closing, ...(joined ? [joined.closing] : [])];
      const heard = joined ? joined.heard : watches;
      return joinDesk(webSocket, {
        until,
        closing: AbortSignal.any(ends),
        heard: (message: Message) => passes(message) && heard(message),
        told: act ? screen.tell : () => {},
      });
    },
    // One question of managed Pateat in the current browser.
    answerPateat(body: Question) {
      if (cleaned) return null;
      stayOpen();
      const answer = named.answer(body);
      // The owner's pages show why a sign-in waits. The alarm stays as it is: notices
      // that keep moving it would switch off every limit that it checks.
      if (body.op === "notice") announce();
      return answer;
    },
    // Whether this task runs an operation in its browser, leaves it idle or is
    // giving it back. An idle one begins its save at freeAt unless it is used
    // again. This changes nothing and waits for nothing.
    usage(): Usage {
      if (early) return { use: "idle", freeAt: new Date(early.idleAt).toISOString() };
      if (!run || run.closing || run.savingAt !== null) return { use: "ending", freeAt: null };
      if (run.operation || named.signsIn()) return { use: "running", freeAt: null };
      return { use: "idle", freeAt: new Date(run.idleAt).toISOString() };
    },
    // Start the browser of a new task before its first operation. The reply to the
    // agent does not wait for it.
    startEarly() {
      waitUntil(
        exclusive(prepareEarly).catch((error) => {
          if (!(error instanceof Refusal)) log("early browser not started", { error });
        }),
      );
    },
    // Another task needs the browser or the profile, and here nothing uses them yet.
    async giveWay() {
      await exclusive(ignore);
      if (early) await drop("early browser given up");
      // One that an earlier instance has left.
      else if (!run) await exclusive(vacate).catch(ignore);
    },
    open(scope: Opened) {
      const { owner, task, authorization, profile } = scope;
      // A second open fails on the primary key.
      sql.exec(
        "INSERT INTO session VALUES (1, ?, ?, ?, ?, NULL, 0, NULL, NULL)",
        owner,
        task,
        authorization,
        profile,
      );
      const { next } = coordinator.open(scope);
      rest(2 * day);
      return { task, next };
    },
    // An exception loses its properties between Workers, so return the reason.
    async call(name: OwnTool, args: Given): Promise<unknown> {
      // The public side has checked that these belong together.
      const tool = tools[name] as (given: Given) => Promise<unknown>;
      try {
        return await tool(args);
      } catch (error) {
        if (!(error instanceof Refusal)) throw error;
        const { reason, operation, holder } = error;
        if (reason === "no_operation" && "operation" in args && args.operation === postponed)
          return { refused: "logins_unavailable" };
        if (reason === "profile_in_use") return { refused: reason, ...(await usageOf(holder)) };
        return operation ? { refused: reason, operation } : { refused: reason };
      }
    },
    async alarm() {
      if (cleaned) return null;
      if (!run) {
        try {
          current();
        } catch (error) {
          if (!(error instanceof Refusal)) throw error;
        }
        // The list still has what an instance before this one told.
        announce();
        if (early) {
          const now = clock();
          if (now >= early.idleAt) return drop("early browser not used");
          setAlarm(Math.min(now + minute, early.idleAt));
          early.browser?.hold();
          waitUntil(Promise.resolve(early.start).catch(ignore));
          return null;
        }
        return exclusive(async () => {
          await stopGuest();
          await cleanUp();
        });
      }
      const now = clock();
      stayOpen();
      const { operation, browser, closing } = run;
      browser?.hold();
      if (closing) waitUntil(closing);
      if (operation) {
        const age = now - operation.startedAt;
        if (operation.owner) {
          if (operation.owner.check(now)) operation.stoppedAt ??= now;
          // The preparation was only slow.
          else if (!operation.stopping.signal.aborted) operation.stoppedAt = null;
        } else if (age >= operationLimit) requestStop(operation);
        // Each call is new pending work with its own time limit.
        waitUntil(operation.work);
        const { stoppedAt } = operation;
        const late = browser
          ? stoppedAt !== null && now - stoppedAt >= operation.stopLimit
          : age >= run.startLimit;
        // A copy with which no browser ever gets ready has to be given up as well.
        if (late && !browser) missed = true;
        if (late) {
          const { id, kind } = operation;
          log("operation given up", { operation: id, kind, ms: age, error: true });
          return abandon(run);
        }
      } else if (run.savingAt !== null) {
        waitUntil(Promise.resolve(run.save));
        if (now - run.savingAt >= saveLimit) run.lease.abort();
      } else if (now >= run.idleAt) {
        // An alarm that waited for the save could not end it.
        save(run);
      }
      schedule();
    },
  };
}
