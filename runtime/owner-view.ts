import type { NamedAccounts } from "./accounts.ts";
import type { Seen, State } from "./browsers.ts";
import { limited, minute } from "./limits.ts";
import { Refusal } from "./refusal.ts";
import type { Ending, Takeover } from "./takeover.ts";
import type { TaskBrowser } from "./task-browser.ts";
import type { Execution } from "./execution.ts";
import type { TaskRecords } from "./task-records.ts";
import type { TemporaryTask } from "./temporary-task.ts";

// Between two tries to tell the list of all tasks.
const tellPause = minute / 6;

/** One open page of the owner, or its connection. */
export interface Page {
  send(text: string): void;
  close(reason?: string): void;
}
interface Options {
  records: TaskRecords;
  coordinator: TemporaryTask;
  named: NamedAccounts;
  browser: TaskBrowser;
  openTabs: Execution["openTabs"];
  control: {
    /** The takeover that goes on or starts. */
    now: () => Takeover | null;
    /** Whether one waits for its browser. */
    starts: () => boolean;
  };
  /** Tell the list of all tasks what the owner can see of this one. */
  tellList: (state: Seen & { version: number }) => Promise<unknown>;
  waitUntil: (work: Promise<unknown>) => void;
  clock: () => number;
  wait: (time: number) => Promise<unknown>;
}

// What the owner sees of one task, on its open pages and in the list of all tasks.
// This only ends a task whose browser belonged to an earlier instance, as every other
// call does.
export function ownerView({
  records,
  coordinator,
  named,
  browser,
  openTabs,
  control,
  tellList,
  waitUntil,
  clock,
  wait,
}: Options) {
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
    if (!seen) return;
    const state: Seen = seen;
    const text = JSON.stringify(state);
    if (text === told.text) return;
    const version = Math.max(clock(), told.version + 1);
    told = { text, version };
    async function send(left: number): Promise<void> {
      if (told.version !== version) return;
      try {
        await limited(() => tellList({ version, ...state }));
      } catch {
        // Nothing may change in this task for a day.
        if (left > 0) return wait(tellPause).then(() => send(left - 1));
        if (told.version === version) told.text = null;
      }
    }
    waitUntil(send(3));
  }

  // What the owner's pages show of the sign-ins in the tabs, without the names of the
  // accounts. A login that runs needs nobody, unless it has a reason.
  function signIns() {
    const found = openTabs().flatMap(({ signIn }) => {
      if (!signIn) return [];
      const { site, state } = signIn;
      const reason = "reason" in signIn ? signIn.reason : null;
      return state !== "running" || reason ? [{ site, state, reason }] : [];
    });
    return found.length ? { signIns: found } : {};
  }

  // The page that a stopped browser has lost.
  function lostPage(asks: boolean) {
    return (asks ? records.asked().address : null) ?? records.lostPage();
  }

  function browserState() {
    const run = browser.opened();
    if (!run) return control.starts() ? "starting" : "stopped";
    if (run.closing || run.savingAt !== null) return "saving";
    return run.browser ? "running" : "starting";
  }
  // When the browser stops if nobody uses it before. Nobody knows that yet while an
  // operation or a login of Pateat runs.
  function endsAt() {
    const run = browser.opened();
    const used = run?.operation || control.now() || named.signsIn();
    return run && browserState() === "running" && !used ? run.idleAt : null;
  }
  // What goes on in this task, or null if it is over.
  function view() {
    let state;
    try {
      browser.current();
      state = coordinator.status();
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      return null;
    }
    const owner = control.now();
    const operation = browser.opened()?.operation;
    // An operation of the owner that is over only waits for its end.
    const working = operation ? !operation.owner : false;
    const asks = owner ? owner.asked : !working && state.operation?.personNeeded === true;
    return { state, owner, operation, working, asks };
  }
  // It outlives the records, so that the list can lose this task.
  let known: { profile: string | null } | null = null;
  function overview() {
    if (!records.gone()) known = records.exists() ? { profile: records.profile() } : null;
    if (!known) return null;
    const seen = view();
    const { profile } = known;
    const run = browser.opened();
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
      since = records.asked().at;
    } else if (!running && seen?.state.profile.phase === "idle")
      // Nothing goes on, but until then the owner can start the browser again.
      until = seen.state.profile.expiresAt;
    return { profile, state: seen && state, running, since, until };
  }
  // Everything that a page of the owner shows. note says how the last takeover
  // of this page ended, or why it could not start. since is when the last script
  // or the time after it began.
  function describe(page: Page) {
    const seen = view();
    if (!seen) return { over: true, note: pages.get(page)?.note };
    const { state, owner, operation, working, asks } = seen;
    const run = browser.opened();
    const stage = browserState();
    const lost = stage === "stopped" ? lostPage(asks) : null;
    return {
      profile: records.profile(),
      browser: stage,
      // A script of the agent runs.
      working,
      since: run?.since ?? null,
      until: endsAt(),
      request: asks ? { message: records.asked().message } : null,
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

  return {
    announce,
    note,
    show,
    lostPage,
    /** What the pages say of an earlier takeover is out of date. */
    forgetNotes() {
      for (const shown of pages.values()) shown.note = null;
    },
    /** Whether the owner can begin to act now. */
    startable(page: Page) {
      const shown = describe(page);
      return "startable" in shown && shown.startable;
    },
    join(page: Page) {
      pages.set(page, { text: null, note: null });
    },
    leave(page: Page) {
      pages.delete(page);
    },
  };
}
export type OwnerView = ReturnType<typeof ownerView>;
