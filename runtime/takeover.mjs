import { inputOf } from "./desk.mjs";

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

// The time in which the owner acts in the browser of a task instead of the
// agent. The owner uses the screen of the browser through Selkies, and nothing
// of that is logged or stored. expired is called when the owner has done
// something but did not come back. changed is called when the page of the owner
// has to show something else, and finished with that page and the reason of the
// end. asked is whether the agent asked for a person. address is a page that a
// restarted browser has lost, so the owner can open it again.
//
// A lost connection never fails the browser. The owner's page connects again and
// goes on.
export function takeover({ clock, expired, changed, finished, asked, address }) {
  let page = null;
  // What the page that acts has. Another page that takes over gets a new one, so
  // nothing that is left of the first page can act.
  let hand = null;
  const grab = () => {
    hand?.link.abort();
    hand = { id: crypto.randomUUID(), link: new AbortController() };
  };
  let open = null;
  let acted = false;
  // The page warns its owner before the agent can read that.
  let typed = false;
  // The owner has sent a file, and how many requests about files still run.
  let sent = false;
  let moving = 0;
  let preparedAt = null;
  let startedAt = null;
  let usedAt;
  let leftAt;
  let result = null;
  let lost = address;
  const over = Promise.withResolvers();
  const used = () => {
    usedAt = clock();
  };
  const ready = () => startedAt !== null && result === null;

  function finish(reason) {
    if (result) return;
    result = reason;
    hand?.link.abort();
    finished(page, reason);
    over.resolve();
    changed();
  }
  // For an end that nobody chose.
  function expire(reason) {
    if (result) return;
    finish(reason);
    if (acted) expired();
  }
  const fail = () => expire(acted ? "lost" : "failed");

  return {
    asked,
    finish,
    over: () => result !== null,
    // What only the page that acts has to know.
    state: () => ({ ready: ready(), typed, sent, lost, hand: hand.id }),
    away: () => page === null,
    holds: (other) => other === page,
    attach(next) {
      if (next === page) return;
      grab();
      page = next;
      changed();
    },
    // The same page has connected again.
    resume(next, id) {
      if (result === null && hand.id === id) page = next;
      changed();
    },
    detach(other) {
      if (other !== page) return;
      page = null;
      leftAt = clock();
      changed();
    },
    // Returns whether the lost page opens again.
    open() {
      if (!ready() || !lost) return false;
      lost = null;
      usedAt = clock();
      open();
      changed();
      return true;
    },
    // One new connection of the page that acts to Selkies. heard returns whether
    // a message may pass. moves starts a request about files and returns what to
    // call once Selkies has taken it.
    join(id) {
      if (!ready() || hand.id !== id) return null;
      const { signal } = hand.link;
      return {
        closing: signal,
        used,
        moves({ acts, sends }) {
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
        heard(message) {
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
    check(now) {
      if (result) return true;
      if (startedAt === null) return preparedAt !== null && now - preparedAt >= prepareLimit;
      const late =
        now - startedAt >= wholeLimit ||
        (!moving && now - usedAt >= unusedLimit) ||
        (!page && now - leftAt >= awayLimit);
      if (!late) return false;
      expire("late");
      return true;
    },
    // Takes the place of a script. Resolves once the browser is ready for one.
    async run(browser, stopping) {
      stopping.addEventListener("abort", () => finish("closed"), { once: true });
      if (stopping.aborted) finish("closed");
      preparedAt = clock();
      // A capture of an earlier script would read what the owner sends.
      await browser.quiet();
      if (!result && !(await browser.screen.ready())) fail();
      if (!result) {
        startedAt = clock();
        usedAt = startedAt;
        leftAt = startedAt;
        open = () => browser.open(address).catch(ignore);
        changed();
      }
      await over.promise;
      const unused = ["late", "failed"].includes(result) && !acted;
      const goesOn = result === "returned" || unused;
      // The agent must not go on while the owner's connection still works or
      // Selkies has what the owner copied.
      if (goesOn) {
        await browser.screen.renew();
        // The site still asks for a person if nobody did anything.
        return { failed: false, personNeeded: asked && unused, tabs: await browser.quiet() };
      }
      // The task ends. A browser that no longer answers must not cost the logins.
      await browser.screen.stop().catch(ignore);
      return { stopped: true, tabs: [] };
    },
  };
}
