import { saveIdle } from "./browser-run.mjs";
import { admitIf, Refusal } from "./refusal.mjs";
import { temporaryTask } from "./temporary-task.mjs";

const minute = 60_000;
// The owner chose three minutes without use. A call can ask for up to 30.
const idleMinutes = 3;
// Checked once a minute. A start or a script that never ends would keep a
// paid browser open.
const startLimit = minute;
const operationLimit = 10 * minute;
const listLimit = 100;

const ignore = () => {};

async function sha256(text) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return new Uint8Array(bytes).toHex();
}

function receipt({ operation, next, firstUnknown }) {
  return { operation, next, firstUnknown };
}

// The Durable Object of one task with an unnamed profile. It owns an admitted
// operation until it ends, even if the caller has left.
//
// guest.start resolves to a browser once Chrome and the relay are ready, and
// gives it to nobody else. browser.run sends one script exactly once. It
// resolves to null only if the script was stopped on request and this browser
// can still be used. It rejects when that is uncertain. guest.stop resolves
// only after a confirmed shutdown, also if no guest was running. setAlarm
// replaces the one alarm of the object, which calls alarm.
export function session({ storage, guest, slots, setAlarm, waitUntil, clock = Date.now }) {
  const { sql } = storage;
  // guest is 1 while a guest may run or a slot may be held.
  sql.exec(`CREATE TABLE IF NOT EXISTS session (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    owner TEXT NOT NULL, task TEXT NOT NULL, authorization TEXT NOT NULL,
    guest INTEGER NOT NULL
  )`);
  const coordinator = temporaryTask(storage, clock);
  // The browser of this instance. A new instance cannot take over an old one.
  let run = null;

  function read() {
    const [row] = sql.exec("SELECT * FROM session").toArray();
    admitIf(row, "no_task");
    const { owner, task, authorization } = row;
    return { owner, task, authorization };
  }
  // End a task whose browser belonged to an earlier instance.
  function current() {
    const scope = read();
    if (!run) coordinator.restarted(scope);
    return scope;
  }
  function schedule() {
    if (!run) return;
    const next = clock() + minute;
    setAlarm(run.operation ? next : Math.min(next, run.idleAt));
  }

  // Starting and stopping the guest never overlap.
  let tail = Promise.resolve();
  function exclusive(action) {
    const result = tail.then(action);
    tail = result.catch(ignore);
    return result;
  }
  // The guest stays recorded, and an alarm stays set, until both steps are
  // confirmed. Repeating them is safe.
  async function stopGuest() {
    const [row] = sql.exec("SELECT task FROM session WHERE guest = 1").toArray();
    if (run || !row) return;
    setAlarm(clock() + minute);
    await guest.stop();
    await slots.release(row.task);
    sql.exec("UPDATE session SET guest = 0");
  }

  // Nothing is known about this browser any more, so the task ends with it.
  async function abandon(lost) {
    if (run === lost) run = null;
    lost.lease.abort();
    coordinator.end(read());
    // On failure the alarm tries again.
    await exclusive(stopGuest).catch(ignore);
  }

  function label(tabs) {
    // A handle names a tab of this browser only. Chrome can use the same
    // number again after a restart.
    const known = new Map([...run.tabs].map(([handle, { id }]) => [id, handle]));
    run.tabs = new Map(
      tabs.slice(0, listLimit).map((tab) => [known.get(tab.id) ?? crypto.randomUUID(), tab]),
    );
  }
  const openTabs = () =>
    [...(run?.tabs ?? [])].map(([handle, { title }]) => ({ tab: handle, title }));

  function render({ text, truncated, screenshots }) {
    const handles = new Map([...run.tabs].map(([handle, { id }]) => [id, handle]));
    return {
      text,
      truncated,
      screenshots: screenshots
        .filter(({ tab }) => handles.has(tab))
        .map(({ tab, width, height, scale, mimeType, data }) => ({
          tab: handles.get(tab),
          width,
          height,
          scale,
          mimeType,
          data,
        })),
    };
  }

  async function perform(owned, scope, { launch, profile }, input, idleLimit) {
    const { id, stop } = owned.operation;
    // In the same turn as the ledger, so that no other operation comes between.
    function finish(state, result) {
      owned.operation = null;
      owned.idleAt = clock() + idleLimit;
      schedule();
      return { ...receipt(state), tabs: openTabs(), files: [], result };
    }
    if (launch) {
      const browser = await guest.start({ launch, lease: owned.lease.signal, waitUntil });
      owned.browser = browser;
      waitUntil(browser.ended.then(() => run === owned && !owned.saving && abandon(owned)));
    }
    // Nothing was sent, so this cancels the operation. A restored profile is
    // not ready before its first operation, so there it also ends the task.
    if (stop.signal.aborted)
      return finish(coordinator.interrupted(scope, id, profile.revision), null);
    const { revision } = coordinator.dispatch(scope, id, profile.revision).profile;
    const outcome = await owned.browser.run(input, stop.signal);
    if (run !== owned) throw new Error("Ended task");
    if (!outcome) return finish(coordinator.interrupted(scope, id, revision), null);
    const { failed, personNeeded, tabs } = outcome;
    const ended = coordinator.complete(scope, id, { failed, personNeeded });
    label(tabs);
    return finish(ended, render(outcome));
  }

  async function own(owned, scope, admitted, input, idleLimit) {
    try {
      return await perform(owned, scope, admitted, input, idleLimit);
    } catch {
      await abandon(owned);
      throw new Refusal("no_task");
    }
  }

  async function admit({ operation, script, tab, repeats = null, keepOpenMinutes }) {
    // keepOpenMinutes does not change what the script does to a site.
    const digest = await sha256(JSON.stringify(["execute", script, tab ?? null]));
    return exclusive(async () => {
      const scope = current();
      // Everything else is a replay or a refusal and needs no browser.
      const wanted = coordinator.status(scope).next === operation;
      if (wanted) admitIf(tab === undefined || run?.tabs.has(tab), "no_tab");
      if (wanted && !run) {
        await stopGuest().catch(() => {
          throw new Refusal("profile_unavailable");
        });
        // Before the slot, so that a crash after this line gives it back.
        setAlarm(clock() + minute);
        sql.exec("UPDATE session SET guest = 1");
        const taken = await slots.take(scope.task);
        if (!taken) sql.exec("UPDATE session SET guest = 0");
        admitIf(taken, "too_many_browsers");
      }
      let admitted;
      try {
        // This also refuses a task that ended during the waits above.
        admitted = coordinator.admit(scope, operation, digest, repeats);
      } catch (error) {
        await stopGuest().catch(ignore);
        throw error;
      }
      if (!admitted.accepted)
        return { reply: { ...receipt(admitted), tabs: openTabs(), files: [], result: null } };
      // No wait between admission and this line.
      if (admitted.launch) run = { lease: new AbortController(), tabs: new Map(), saving: false };
      run.operation = { id: operation, stop: new AbortController(), startedAt: clock() };
      const input = { script, tab: run.tabs.get(tab)?.id ?? null };
      const work = own(run, scope, admitted, input, (keepOpenMinutes ?? idleMinutes) * minute);
      run.operation.work = work.catch(ignore);
      waitUntil(run.operation.work);
      schedule();
      return { work };
    });
  }

  async function stopIdle(owned, scope) {
    owned.saving = true;
    try {
      const { revision } = coordinator.status(scope).profile;
      const { browser, lease } = owned;
      await saveIdle({ task: coordinator, scope, revision, lease: lease.signal, browser, guest });
    } catch {
      // Without a confirmed save the task has ended.
      coordinator.end(scope);
    }
    if (run === owned) run = null;
    await exclusive(stopGuest);
  }

  const tools = {
    async execute(args) {
      const { reply, work } = await admit(args);
      return reply ?? work;
    },
    status({ operation }) {
      const state = coordinator.status(current(), operation);
      const { phase } = state.profile;
      const browser = phase === "new" ? "not_started" : run && !run.saving ? "running" : "stopped";
      return { ...receipt(state), browser, tabs: run?.saving ? [] : openTabs(), files: [] };
    },
    async cancel({ operation }) {
      const scope = current();
      coordinator.status(scope, operation);
      const running = run?.operation;
      admitIf(running?.id === operation, "not_running");
      running.stop.abort();
      await running.work;
      return receipt(coordinator.status(scope, operation));
    },
    async close_session() {
      const scope = read();
      coordinator.end(scope);
      const closed = run;
      run = null;
      closed?.lease.abort();
      await exclusive(stopGuest);
      return { closed: true };
    },
  };

  return {
    open(scope) {
      const { owner, task, authorization } = scope;
      // A second open fails on the primary key.
      sql.exec("INSERT INTO session VALUES (1, ?, ?, ?, 0)", owner, task, authorization);
      return { task, next: coordinator.open(scope).next };
    },
    // An exception loses its properties between Workers, so return the reason.
    async call(name, args) {
      try {
        return await tools[name](args);
      } catch (error) {
        if (!(error instanceof Refusal)) throw error;
        const { reason, operation } = error;
        return operation ? { refused: reason, operation } : { refused: reason };
      }
    },
    async alarm() {
      if (!run) {
        try {
          current();
        } catch (error) {
          if (!(error instanceof Refusal)) throw error;
        }
        return exclusive(stopGuest);
      }
      schedule();
      run.browser?.hold();
      const { operation } = run;
      if (operation) {
        // Each call is new pending work with its own time limit.
        waitUntil(operation.work);
        const age = clock() - operation.startedAt;
        if (age >= operationLimit) operation.stop.abort();
        // It did not start, or it did not stop when asked.
        if (age >= (run.browser ? operationLimit + minute : startLimit)) await abandon(run);
      } else if (!run.saving && clock() >= run.idleAt) {
        await stopIdle(run, read());
      }
    },
  };
}
