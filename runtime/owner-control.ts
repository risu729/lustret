import type { Log } from "../mcp/log.ts";
import {
  joinDesk,
  type Message,
  movesFiles,
  passes,
  type Sent,
  unhurried,
  watches,
} from "./desk.ts";
import { minute } from "./limits.ts";
import type { OwnerView, Page } from "./owner-view.ts";
import { Refusal } from "./refusal.ts";
import { type Ending, type Takeover, takeover } from "./takeover.ts";
import type { Run, TaskBrowser, Usage } from "./task-browser.ts";
import type { Execution } from "./execution.ts";
import type { TemporaryTask } from "./temporary-task.ts";

// Ending the owner's screen and the captures of scripts takes seconds.
const ownerStopLimit = 1.5 * minute;

interface Options {
  coordinator: TemporaryTask;
  browser: TaskBrowser;
  operations: Execution;
  view: OwnerView;
  /** How another task uses the profile that this one needs. */
  usageOf: (holder?: string | null) => Promise<Usage>;
  waitUntil: (work: Promise<unknown>) => void;
  log: Log;
  clock: () => number;
}

// What the owner does in one task: act in its browser instead of the agent, stop it,
// and reach Selkies in it.
export function ownerControl({
  coordinator,
  browser,
  operations,
  view,
  usageOf,
  waitUntil,
  log,
  clock,
}: Options) {
  // The takeover that a page can join. pending is one that still waits for its
  // browser.
  let pending: Takeover | null = null;
  function control() {
    const owner = browser.opened()?.operation?.owner ?? pending;
    return owner?.over() ? null : owner;
  }
  // Other pages, and one that opens later, show the end of a takeover too.
  function handBack(page: Page | null, reason: Ending) {
    const run = browser.opened();
    if (run && (reason === "returned" || reason === "late" || reason === "lost"))
      run.handed = reason;
    if (page) view.note(page, reason);
  }

  // The owner stops the browser. Its logins are saved, and the task goes on with
  // the next call. A script has to end first.
  function halt() {
    const owned = browser.opened();
    if (!owned || (owned.operation && !owned.operation.owner)) return;
    control()?.finish("stopped");
    async function rested(halted: Run) {
      await halted.operation?.work;
      if (
        browser.opened() !== halted ||
        halted.operation ||
        halted.closing ||
        halted.savingAt !== null
      )
        return;
      browser.save(halted);
      browser.schedule();
    }
    waitUntil(rested(owned));
  }

  async function take(page: Page) {
    browser.current();
    const run = browser.opened();
    const { next: operation, operation: last } = coordinator.status();
    if (operation === null) return;
    const asks = last?.personNeeded === true;
    const owner = takeover({
      clock,
      changed: view.announce,
      finished: handBack,
      asked: asks,
      address: run?.hadPage ? null : view.lostPage(asks),
    });
    pending = owner;
    if (run) run.handed = null;
    try {
      owner.attach(page);
      await operations.admit({
        operation,
        // Two takeovers are never the same operation.
        input: ["takeover", crypto.randomUUID()],
        limit: ownerStopLimit,
        owner,
        send(opened, stopping) {
          pending = null;
          return owner.run(opened, stopping);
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
      view.announce();
    }
  }

  return {
    /** The takeover that goes on or starts. */
    now: control,
    /** Whether one waits for its browser. */
    starts: () => pending !== null,
    // One open page of the owner, whose connection can send a text and close.
    // Opening it changes nothing in the task. A page that has acted and lost its
    // connection names its hand to go on, unless another page acts by now.
    connect(page: Page, hand: string | null = null) {
      view.join(page);
      if (hand) control()?.resume(page, hand);
      // The list can have missed this task.
      view.announce();
      view.show(page);
      return {
        // Without a browser there is nothing to see.
        needed: () => browser.opened() !== null || pending !== null,
        left() {
          view.leave(page);
          control()?.detach(page);
        },
        hear(text: string) {
          const owner = control();
          if (text === '{"start":true}') {
            view.note(page, null);
            if (owner) return owner.attach(page);
            if (view.startable(page)) waitUntil(take(page));
          } else if (text === '{"stop":true}') halt();
          else if (!owner?.holds(page)) return;
          else if (text === '{"return":true}') owner.finish("returned");
          else if (text === '{"open":true}') {
            const run = browser.opened();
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
      const screen = browser.opened()?.browser?.screen.current();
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
  };
}
