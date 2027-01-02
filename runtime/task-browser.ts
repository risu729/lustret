import type { Log } from "../mcp/log.ts";
import type { NamedAccounts } from "./accounts.ts";
import { saveIdle } from "./browser-run.ts";
import type { Released, Taken } from "./browsers.ts";
import type { Browser, Guest } from "./container.ts";
import type { TaskFiles } from "./files.ts";
import { askLimit, day, idleMinutes, ignore, limited, minute } from "./limits.ts";
import type { Tab } from "./script.ts";
import { admitIf, Refusal } from "./refusal.ts";
import type { Ending, Takeover } from "./takeover.ts";
import type { TaskRecords } from "./task-records.ts";
import type { Launch, TemporaryTask } from "./temporary-task.ts";

// The alarm checks these. A step that never ends would keep a paid browser
// open.
const startLimit = 2 * minute;
// A saved copy can have to move to another image first.
const restoreLimit = 7 * minute;
const operationLimit = 10 * minute;
const saveLimit = 5 * minute;
// What browser.keep needs at most.
const keepLimit = 2.5 * minute;

export interface Operation {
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
export interface Run {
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
/** A run that can start, as the browsers object lends it. */
type Lent = Extract<Taken, { snapshot: unknown }>;
/** How a task uses its browser, for another one that waits for the same profile. */
export interface Usage {
  use: "running" | "idle" | "ending" | "unknown";
  freeAt: string | null;
}
/** The object with all browsers of the owner. See browsers.ts. */
export interface Slots {
  take(run: string, profile: string | null, task: string | null, early: boolean): Promise<Taken>;
  release(run: string, state: Released): Promise<unknown>;
  use(run: string): Promise<unknown>;
  giveWay(task: string): Promise<unknown>;
}

interface Options {
  task: string;
  storage: DurableObjectStorage;
  records: TaskRecords;
  coordinator: TemporaryTask;
  named: NamedAccounts;
  guest: Guest;
  browsers: Slots;
  files: Pick<TaskFiles, "clear">;
  setAlarm: (at: number) => void;
  waitUntil: (work: Promise<unknown>) => void;
  log: Log;
  clock: () => number;
  /** Something that the owner can see is about to change. */
  changed: () => void;
  /** The task has ended with its browser. */
  ended: () => void;
}

export function browserOf({ browser }: Run) {
  if (!browser) throw new Error("Lost browser");
  return browser;
}

// The browser of one task, from its start to its end: a start ahead of the first
// operation, the slot that the browsers object lends, the save when nobody uses it,
// and the alarm that limits each of these steps. What runs in the browser belongs to
// execution.ts. Only this file starts and ends one. What goes on in
// it is written into the Run by the others.
//
// guest.start calls begin right before Chrome starts, with whether the saved copy
// could not be used. It resolves to a browser once Chrome and the relay are ready,
// and gives it to nobody else. It calls changed when the owner's screen comes or goes.
// guest.stop resolves only after a confirmed shutdown, also if no guest was running.
//
// browser.run sends one script exactly once and resolves to an outcome within the
// limits of the public contract. A script whose tab has closed is an outcome with
// failed set. After signal it can resolve with stopped set, only if the script has
// ended and this browser can still be used. It rejects when that is uncertain.
// browser.clear closes the tabs of one site, deletes its data and resolves to whether
// Chrome confirmed that as cleared. It cannot be stopped. Both list the open tabs, and
// used of an outcome names the tabs where a script without a choice goes on.
// browser.report looks for files that were completed after a script, and browser.keep
// does so for the last time. browser.screen is what the owner sees, and browser.open
// and browser.quiet serve the owner's takeover. browser.lastPage resolves to the
// address that the owner can open again after a stop.
//
// browsers.giveWay asks another task to stop a browser that it has not used yet.
export function taskBrowser({
  task,
  storage,
  records,
  coordinator,
  named,
  guest,
  browsers,
  files,
  setAlarm,
  waitUntil,
  log,
  clock,
  changed,
  ended,
}: Options) {
  if (records.slot()?.held) log("browser left by an earlier instance", { error: true });
  // The browser of this instance. A new instance cannot take over an old one.
  let run: Run | null = null;
  // One that has been started for the first operation, before that is known. It
  // becomes run then. Until then nothing has happened in it, so it ends without a
  // trace, and the owner does not see the task.
  let early: Run | null = null;
  // A start that has not settled can still bring a container up.
  let starting = false;
  let lastStart: Promise<void> | null = null;
  // The browsers object still has to hear that the saved copy could not serve a call.
  let missed = false;
  // Whether the agent still has to hear that the profile has lost its logins. An
  // earlier instance did not leave that behind.
  let untold: boolean | null = null;

  // End a task whose browser belonged to an earlier instance.
  function current() {
    const profile = records.profile();
    if (!run) coordinator.restarted();
    return profile;
  }
  // A login that Pateat runs keeps the browser open, for a limited time, and then
  // long enough for the agent to see how it ended.
  function stayOpen() {
    if (run && named.signsIn()) run.idleAt = Math.max(run.idleAt, clock() + idleMinutes * minute);
  }
  function schedule() {
    changed();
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
    const slot = records.slot();
    if (run || early || !slot) return;
    const { held, used, copy } = slot;
    if (held === null) return rest();
    setAlarm(clock() + minute);
    const late = starting;
    await stop();
    // Stop it again when the start has settled, or at the next alarm.
    if (late) return;
    const heard = untold === null ? null : !untold;
    const scripts = records.scripts();
    const state = { used: used === 1, snapshot: copy, scripts, missed, heard };
    await limited(() => browsers.release(held, state));
    missed = false;
    untold = null;
    records.released();
    rest();
    changed();
  }
  // Without a browser the only thing left to do is to clean up.
  function rest() {
    setAlarm(records.scheduleClean());
  }
  async function cleanUp() {
    if (run || !records.due()) return;
    // The bucket deletes a limited number at once. Come back for the others.
    setAlarm(clock() + minute);
    if (!(await files.clear())) return;
    // An upload was announced in the meantime.
    if (!records.due()) return;
    await records.clear();
    changed();
  }

  // Nothing is known about this browser any more, so the task ends with it.
  async function abandon(lost: Run) {
    if (run === lost) run = null;
    ended();
    lost.lease.abort();
    records.profile();
    coordinator.end();
    changed();
    // On failure the alarm tries again.
    await exclusive(stopGuest).catch(ignore);
  }

  // Take one of the owner's browsers, with the newest copy of a named profile. Call
  // this in exclusive, and only without a browser. ahead is for one that nothing
  // uses yet. Such a browser of another task gives way to every other call.
  async function hold(profile: string | null, ahead = false) {
    // Before the call, so that a crash after this line gives it back.
    setAlarm(clock() + minute);
    const held = crypto.randomUUID();
    records.hold(held);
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
    if (taken.refused) records.hold(null);
    return taken;
  }
  // unnamed is the launch of a task without a named profile.
  function newRun(
    profile: string | null,
    { lost = false, snapshot, optional }: Lent,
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
      if (!emptied && optional) records.use();
      return storage.sync();
    }
    function seen() {
      if (owned.browser?.screen.failed()) owned.operation?.owner?.fail();
      changed();
    }
    starting = true;
    const startedAt = clock();
    try {
      owned.browser = await guest.start({ launch, lease, waitUntil, begin, changed: seen });
    } finally {
      starting = false;
    }
    const { browser, emptied } = owned;
    const ms = clock() - startedAt;
    log("browser started", { kind: launch.kind, emptied, ms, ...(owned.early && { early: true }) });
    changed();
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
    const profile = current();
    const taken = await hold(profile, true);
    if (taken.refused) return;
    // The task can have ended during that wait.
    coordinator.status();
    // This copy has failed several times. Its next try gives it up, which is not for
    // a browser that perhaps nobody uses.
    if (taken.optional) {
      await stopGuest();
      return;
    }
    const idleAt = clock() + idleMinutes * minute;
    const owned: Run = { ...newRun(profile, taken), early: true, idleAt };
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

  // Only a help for the owner, so the save goes on without it.
  async function keepPage(browser: Browser) {
    const address = await limited(() => browser.lastPage(), askLimit).catch(() => null);
    // An owner who has not opened the page again can still do that later.
    if (address) records.losePage(address);
  }
  async function stopIdle(owned: Run, profile: string | null, savingAt: number) {
    // No operation can start any more when this is called.
    async function close() {
      const browser = browserOf(owned);
      if (!owned.last) await keepPage(browser);
      await browser.close();
    }
    try {
      const { revision = 0 } = coordinator.status().profile;
      const { lease } = owned;
      // One turn without a wait writes both records, or neither.
      function saved(...args: Parameters<typeof coordinator.saved>) {
        const state = coordinator.saved(...args);
        if (profile !== null) records.saved(args[1]);
        // A first call that was cancelled has sent nothing.
        if (!owned.emptied) records.use();
        return state;
      }
      await saveIdle({
        task: { ...coordinator, saved },
        revision,
        lease: lease.signal,
        browser: { close },
        guest: { snapshot: () => guest.snapshot(), stop },
      });
      if (owned.closing) coordinator.end();
      else records.keepFor(2 * day);
      log("browser saved", { ms: clock() - savingAt });
    } catch (error) {
      log("browser not saved", { ms: clock() - savingAt, error });
      // Without a confirmed save the task has ended.
      coordinator.end();
    }
    if (run === owned) run = null;
    changed();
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
    changed();
    owned.save = stopIdle(owned, records.profile(), savingAt);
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

  // Only for the lists, so nothing waits for it.
  function reportUse() {
    const held = records.slot()?.held;
    if (held) waitUntil(limited(() => browsers.use(held)).catch(ignore));
  }
  // Another task needs the browser or the profile, and here nothing uses them yet.
  async function giveWay() {
    await exclusive(ignore);
    if (early) await drop("early browser given up");
    // One that an earlier instance has left.
    else if (!run) await exclusive(vacate).catch(ignore);
  }

  return {
    /** The browser that an operation uses or has used, and not an early one. */
    opened: () => run,
    exclusive,
    current,
    schedule,
    stayOpen,
    requestStop,
    launch: launchRun,
    save,
    abandon,
    giveWay,
    // Start the browser of a new task before its first operation. The reply to the
    // agent does not wait for it.
    startEarly() {
      waitUntil(
        exclusive(prepareEarly).catch((error) => {
          if (!(error instanceof Refusal)) log("early browser not started", { error });
        }),
      );
    },
    rest,

    started: () => run !== null || early !== null,
    // Get a browser for the operation that is about to be admitted. Call this in
    // exclusive, and only without one.
    async lend(profile: string | null): Promise<Lent> {
      await vacate().catch(() => {
        throw new Refusal("profile_unavailable");
      });
      // The next one would overwrite this, and then nobody could give it back.
      admitIf(records.slot()?.held === null, "profile_unavailable");
      const answer = await hold(profile);
      if (answer.refused) throw new Refusal(answer.refused, { holder: answer.holder });
      return answer;
    },
    /** The operation was not admitted. Give back what lend has taken. */
    giveBack: () => stopGuest().catch(ignore),
    /** The operation was admitted and starts the browser. Call this without a wait. */
    begin(profile: string | null, lent: Lent | null, launch: Launch) {
      if (!early && !lent) throw new Error("Unavailable browser");
      run = early ?? (lent && newRun(profile, lent, launch));
      if (early) reportUse();
      early = null;
      records.keepFor(null);
    },
    /** The saved copy could not be used this time, and nothing ran. */
    async giveUp(owned: Run) {
      missed = true;
      records.keepFor(2 * day);
      run = null;
      owned.lease.abort();
      changed();
      await exclusive(stopGuest).catch(ignore);
    },
    /** Whether the reply to the agent has to say that the logins are lost. */
    loginsLost: () => untold === true,
    agentKnows() {
      untold = false;
    },

    // End the task. This fails if the browser might still run.
    async close(profile: string | null) {
      if (run && profile !== null) {
        run.closing ??= closeNamed(run);
        waitUntil(run.closing);
        await run.closing;
      }
      coordinator.end();
      const closed = run;
      run = null;
      ended();
      changed();
      const keeps = closed?.browser && closed.savingAt === null;
      if (!keeps) closed?.lease.abort();
      const left = keeps ? keepFiles(closed) : null;
      records.keepFor(null);
      if (early) await drop("early browser not used");
      // The alarm cannot stop it before its files are kept.
      const stopped = exclusive(async () => {
        await left;
        await stopGuest();
      });
      waitUntil(stopped.catch(ignore));
      await stopped;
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

    async alarm() {
      if (records.gone()) return null;
      if (!run) {
        try {
          current();
        } catch (error) {
          if (!(error instanceof Refusal)) throw error;
        }
        // The list still has what an instance before this one told.
        changed();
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
export type TaskBrowser = ReturnType<typeof taskBrowser>;
