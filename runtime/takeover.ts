import { inputOf, type Message } from "./desk.ts";
import type { Page } from "./owner-view.ts";
import type { Acted, Stopped, Tabs } from "./script.ts";

const minute = 60_000;
// Without any of these a forgotten page would keep a paid browser open. The
// alarm of the task checks them once a minute.
const wholeLimit = 60 * minute;
const unusedLimit = 10 * minute;
// Phones lose their connection when their owner changes to another app.
const awayLimit = 5 * minute;
// Ending the captures of earlier scripts takes seconds.
const prepareLimit = 2 * minute;

const ignore = () => {};

interface Options {
  clock: () => number;
  changed: () => void;
  finished: (page: Page | null, reason: Ending) => void;
  asked: boolean;
  address: string | null;
}
/** How a takeover has ended, or why it could not start. */
export type Ending =
  | "returned"
  | "late"
  | "lost"
  | "failed"
  | "closed"
  | "stopped"
  | "raced"
  | { refused: string; use?: string; freeAt?: string | null };
/** What a takeover needs of the browser of a task. */
export interface Taken {
  screen: {
    retire(): void;
    ready(): Promise<boolean>;
    renew(): Promise<void>;
    stop(): Promise<void>;
  };
  open(url: string): Promise<unknown>;
  quiet(): Promise<Tabs>;
}
interface Hand {
  id: string;
  link: AbortController;
}
export type Takeover = ReturnType<typeof takeover>;
// The time in which the owner acts in the browser of a task instead of the
// agent. The owner uses the screen of the browser through Selkies, and nothing
// of that is logged or stored. changed is called when the page of the owner has
// to show something else, and finished with that page and the reason of the end.
// asked is whether the agent asked for a person. address is a page that a
// restarted browser has lost, so the owner can open it again.
//
// However it ends, the browser goes back to the agent, unless the task closes.
//
// A lost connection never fails the browser. The owner's page connects again and
// goes on.
export function takeover({ clock, changed, finished, asked, address }: Options) {
  let page: Page | null = null;
  // What the page that acts has. Another page that takes over gets a new one, so
  // nothing that is left of the first page can act.
  let hand: Hand | null = null;
  const grab = () => {
    hand?.link.abort();
    hand = { id: crypto.randomUUID(), link: new AbortController() };
  };
  let open: ((url: string) => void) | null = null;
  let opened = false;
  // The screen that ends with this takeover.
  let screen: Taken["screen"] | null = null;
  let acted = false;
  // The page warns its owner before the agent can read that.
  let typed = false;
  // The owner has sent a file, and how many requests about files still run.
  let sent = false;
  let moving = 0;
  let preparedAt: number | null = null;
  let startedAt: number | null = null;
  let usedAt = 0;
  let leftAt = 0;
  let result: Ending | null = null;
  let lost = address;
  const over = Promise.withResolvers<void>();
  const used = () => {
    usedAt = clock();
  };
  const ready = () => startedAt !== null && result === null;

  function finish(reason: Ending) {
    if (result) return;
    result = reason;
    if (startedAt !== null) screen?.retire();
    hand?.link.abort();
    finished(page, reason);
    over.resolve();
    changed();
  }
  const fail = () => finish(acted ? "lost" : "failed");
  // When the browser goes back by itself if nothing else happens.
  const ending = (from: number) =>
    Math.min(
      from + wholeLimit,
      moving ? Infinity : usedAt + unusedLimit,
      page ? Infinity : leftAt + awayLimit,
    );

  return {
    asked,
    finish,
    over: () => result !== null,
    // What only the page that acts has to know.
    state: () => ({ ready: ready(), typed, sent, lost, hand: hand?.id }),
    away: () => page === null,
    ending: () => (startedAt !== null && ready() ? ending(startedAt) : null),
    holds: (other: Page) => other === page,
    attach(next: Page) {
      if (next === page) return;
      grab();
      page = next;
      changed();
    },
    // The same page has connected again.
    resume(next: Page, id: string) {
      if (result === null && hand?.id === id) page = next;
      changed();
    },
    detach(other: Page) {
      if (other !== page) return;
      page = null;
      leftAt = clock();
      changed();
    },
    // Returns whether the lost page opens again.
    open() {
      if (!ready() || !lost) return false;
      const url = lost;
      lost = null;
      usedAt = clock();
      open?.(url);
      changed();
      return true;
    },
    // One new connection of the page that acts to Selkies. heard returns whether
    // a message may pass. moves starts a request about files and returns what to
    // call once Selkies has taken it.
    join(id: string) {
      if (!ready() || hand?.id !== id) return null;
      const { signal } = hand.link;
      return {
        closing: signal,
        used,
        moves({ acts, sends }: { acts: boolean; sends: boolean }) {
          moving += 1;
          acted ||= acts;
          if (sends && !sent) {
            sent = true;
            changed();
          }
          return () => {
            moving -= 1;
            used();
          };
        },
        heard(message: Message) {
          if (signal.aborted) return false;
          const input = inputOf(message);
          if (!input) return true;
          used();
          acted ||= input.acted;
          if (input.typed && !typed) {
            typed = true;
            changed();
          }
          return true;
        },
      };
    },
    // Selkies is gone for good.
    fail: () => ready() && fail(),
    // Returns whether the browser should have come to rest by now.
    check(now: number) {
      if (result) return true;
      if (startedAt === null) return preparedAt !== null && now - preparedAt >= prepareLimit;
      if (now < ending(startedAt)) return false;
      finish("late");
      return true;
    },
    // Takes the place of a script. Resolves once the browser is ready for one.
    async run(browser: Taken, stopping: AbortSignal): Promise<Acted | Stopped> {
      stopping.addEventListener("abort", () => finish("closed"), { once: true });
      if (stopping.aborted) finish("closed");
      preparedAt = clock();
      ({ screen } = browser);
      // A capture of an earlier script would read what the owner sends.
      const first = await browser.quiet();
      const before = new Set(first.map(({ id }) => id));
      if (!result && !(await browser.screen.ready())) fail();
      if (!result) {
        startedAt = clock();
        usedAt = startedAt;
        leftAt = startedAt;
        open = (url) => {
          opened = true;
          browser.open(url).catch(ignore);
        };
        changed();
      }
      await over.promise;
      if (result === "closed") {
        // A browser that no longer answers must not cost the logins.
        await browser.screen.stop().catch(ignore);
        return { stopped: true, tabs: [] };
      }
      // The owner gave it back before it was ready, so nothing of the owner is in it.
      if (startedAt === null && result !== "failed")
        return { failed: false, personNeeded: asked, tabs: first };
      // The agent must not go on while the owner's connection still works or
      // Selkies has what the owner copied.
      await browser.screen.renew();
      // The site still asks for a person if nobody did anything.
      const unused = result !== "returned" && !acted;
      const tabs = await browser.quiet();
      const outcome = { failed: false, personNeeded: asked && unused, tabs };
      // The agent goes on in the page that the owner opened again. Its tab is there
      // before the page has loaded, and stays if that fails.
      const added = opened ? tabs.filter(({ id }) => !before.has(id)) : [];
      return added.length ? { ...outcome, used: added.map(({ id }) => id) } : outcome;
    },
  };
}
