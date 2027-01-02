import type { Log } from "../mcp/log.ts";
import { newTab } from "../mcp/tools.ts";
import type { NamedAccounts } from "./accounts.ts";
import type { Browser } from "./container.ts";
import type { TaskFiles } from "./files.ts";
import { idleMinutes, ignore, minute } from "./limits.ts";
import type { Receipt } from "./operations.ts";
import { admitIf, Refusal } from "./refusal.ts";
import type { Acted, Input, Outcome, Screenshot, Stopped, Tabs } from "./script.ts";
import type { Takeover } from "./takeover.ts";
import { browserOf, type Operation, type Run, type TaskBrowser } from "./task-browser.ts";
import type { TaskRecords } from "./task-records.ts";
import type { Admitted, TemporaryTask } from "./temporary-task.ts";

// The owner has to see the agent's message first, and to tell it afterwards.
const personMinutes = 10;
const listLimit = 100;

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

interface Options {
  storage: Pick<DurableObjectStorage, "sync">;
  records: TaskRecords;
  coordinator: TemporaryTask;
  named: NamedAccounts;
  browser: TaskBrowser;
  files: Pick<TaskFiles, "list">;
  waitUntil: (work: Promise<unknown>) => void;
  log: Log;
  clock: () => number;
  /** An operation was admitted, so what a page says of an earlier takeover is out of date. */
  admitted: () => void;
}

async function sha256(text: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return new Uint8Array(bytes).toHex();
}

export function receipt({ operation, next, firstUnknown }: Receipt): Receipt {
  return { operation, next, firstUnknown };
}

function label(owned: Run, tabs: Tabs) {
  // A handle names a tab of this browser only. Chrome can use the same
  // number again after a restart.
  const known = new Map([...owned.tabs].map(([handle, { id }]) => [id, handle]));
  owned.tabs = new Map(
    tabs.slice(0, listLimit).map((tab) => [known.get(tab.id) ?? crypto.randomUUID(), tab]),
  );
}

// The operations of one task: each goes to the browser at most once, under the rules of
// temporary-task.ts, and ends with a receipt and the open tabs. It goes on until its
// end, even if the caller has left.
export function execution({
  storage,
  records,
  coordinator,
  named,
  browser,
  files,
  waitUntil,
  log,
  clock,
  admitted: onAdmitted,
}: Options) {
  // The result of the last script, for a caller that no longer got the reply. It
  // is stored nowhere, and the next operation replaces it.
  let kept: { id: string; result: Result } | null = null;
  // The last call that the saved copy could not serve yet.
  let postponed: string | null = null;
  const keptFor = (id: string) => (kept?.id === id ? kept.result : null);

  const openTabs = () =>
    [...(browser.opened()?.tabs ?? [])].map(([tab, { id, title }]) => {
      const signIn = named.signIn(id);
      return signIn ? { tab, title, signIn } : { tab, title };
    });

  async function perform(
    owned: Run,
    operation: Operation,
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
      browser.schedule();
      return { ...receipt(state), tabs: openTabs(), files: files.list(), result };
    }
    if (launch) await (owned.start ?? browser.launch(owned));
    const { revision: admitted = 0 } = profile;
    // Nothing was sent, so this cancels the operation. A restored profile is
    // not ready before its first operation, so there it also ends the task.
    if (stopping.signal.aborted) return finish(coordinator.interrupted(id, admitted), null);
    if (!owned.emptied || !script) records.use();
    // The agent goes on somewhere else, or deletes what that site has kept.
    if (!owner) records.forgetPage();
    const { revision } = coordinator.dispatch(id, admitted).profile;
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
      if (script && sentAt !== null) records.countScript(clock() - sentAt);
    });
    lease.throwIfAborted();
    // The task was closed, and only keeps its files now.
    if (browser.opened() !== owned) throw new Error("Lost browser");
    label(owned, outcome.tabs);
    owned.used = outcome.used ?? owned.used;
    if (outcome.stopped) return finish(coordinator.interrupted(id, revision), null);
    const { failed, personNeeded, message, address = null } = outcome;
    const ended = coordinator.complete(id, { failed, personNeeded });
    if (message !== undefined) {
      records.ask(message, address);
      owned.hadPage = true;
    }
    // An owner who did nothing has seen the request already.
    const waits = personNeeded && !owner;
    const idle = waits ? Math.max(idleLimit, personMinutes * minute) : idleLimit;
    if (outcome.text === undefined) return finish(ended, null, idle);
    const { text, truncated, screenshots } = outcome;
    const result: Result = {
      text,
      truncated,
      screenshots,
      ...(browser.loginsLost() && { loginsLost: true }),
    };
    if (owned.emptied) records.use();
    owned.emptied = false;
    browser.agentKnows();
    kept = { id, result };
    return finish(ended, result, idle);
  }

  // The saved copy could not be used this time. Nothing ran, so both the copy and
  // the task are as before the call.
  async function postpone(owned: Run, id: string, admitted: Admitted) {
    coordinator.postpone(id, admitted);
    postponed = id;
    await browser.giveUp(owned);
    return true;
  }

  async function own(
    owned: Run,
    running: Operation,
    admitted: Admitted,
    send: Send,
    idleLimit: number,
  ) {
    const { id: operation, kind, startedAt } = running;
    try {
      return await perform(owned, running, admitted, send, idleLimit);
    } catch (error) {
      // Otherwise the alarm or the end of the browser was first, which has a line of
      // its own, or the task was closed.
      const cause = browser.opened() === owned ? { error } : {};
      const message = owned.browser ? "operation lost" : "browser not started";
      log(message, { operation, kind, ms: clock() - startedAt, ...cause });
      const unavailable = error instanceof Refusal && error.reason === "logins_unavailable";
      if (unavailable && browser.opened() === owned && !owned.closing) {
        const waits = await postpone(owned, operation, admitted).catch(() => false);
        if (waits) throw error;
      }
      // close_session stops this browser once it has kept the files.
      if (!owned.leaving) await browser.abandon(owned);
      throw new Refusal("no_task");
    }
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
    const admission = await browser.exclusive(async (): Promise<Admission> => {
      const profile = browser.current();
      const run = browser.opened();
      admitIf(!run?.closing, "no_task");
      // The agent still has the ID that the takeover used.
      admitIf(!run?.operation?.owner || run.operation.id !== operation, "owner_in_control");
      // Everything else is a replay or a refusal and needs no browser.
      const wanted = coordinator.status().next === operation;
      if (wanted) admitIf(tab === undefined || tab === newTab || run?.tabs.has(tab), "no_tab");
      const lent = wanted && !browser.started() ? await browser.lend(profile) : null;
      let admitted: Admitted & Receipt & { accepted: boolean };
      try {
        // This also refuses a task that ended during the waits above.
        admitted = coordinator.admit(operation, digest, repeats);
      } catch (error) {
        await browser.giveBack();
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
      if (run) run.handed = null;
      onAdmitted();
      named.forgetSignedIn();
      if (accounts) named.name(accounts);
      if (admitted.launch) {
        named.forget();
        browser.begin(profile, lent, admitted.launch);
      }
      const used = browser.opened();
      if (!used) throw new Error("Unavailable browser");
      used.since = clock();
      const running: Operation = {
        id: operation,
        kind: String(input[0]),
        script: input[0] === "execute",
        stopping: new AbortController(),
        startedAt: used.since,
        stoppedAt: null,
        stopLimit: limit,
        owner,
        work: Promise.resolve(),
      };
      used.operation = running;
      const chosen = tab === undefined ? null : (used.tabs.get(tab)?.id ?? null);
      const target = { tab: chosen, last: tab === undefined ? used.used : [] };
      const work = own(
        used,
        running,
        admitted,
        (opened, stopping) => send(opened, stopping, target),
        (keepOpenMinutes ?? idleMinutes) * minute,
      );
      running.work = work.catch(ignore);
      waitUntil(running.work);
      browser.schedule();
      return { outcome: work };
    });
    return "reply" in admission ? admission.reply : admission.outcome;
  }

  return {
    admit,
    openTabs,
    /** The result of this operation, if it is the last one. */
    resultOf: keptFor,
    /** Whether the saved copy could not serve this call, which then left no record. */
    wasPostponed: (id: unknown) => postponed !== null && id === postponed,
    forget() {
      kept = null;
    },
  };
}
export type Execution = ReturnType<typeof execution>;
