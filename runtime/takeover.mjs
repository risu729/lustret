import { inputOf, joinDesk, passes } from "./desk.mjs";

const minute = 60_000;
// Without any of these a forgotten page would keep a paid browser open. The
// alarm of the task checks them once a minute.
const wholeLimit = 60 * minute;
const unusedLimit = 10 * minute;
// Phones lose their connection when their owner changes to another app.
const awayLimit = 5 * minute;
// Ending the captures of earlier scripts takes seconds.
const prepareLimit = 2 * minute;
// Selkies that keeps ending by itself.
const deskLimit = 5;

const ignore = () => {};
const missing = () => new Response(null, { status: 404 });

// The time in which the owner acts in the browser of a task instead of the
// agent. The owner sees and uses the screen of the browser through Selkies, and
// nothing of that is logged or stored. expired is called when the owner has done
// something but did not come back. address is a page that a restarted browser has
// lost, so the owner can open it again.
//
// A lost connection never fails the browser. The owner's page connects again and
// goes on.
export function takeover({ clock, expired, address }) {
  let connection = null;
  let open = null;
  let acted = false;
  // The page warns its owner before the agent can read that.
  let typed = false;
  let preparedAt = null;
  let startedAt = null;
  let usedAt;
  let leftAt;
  let result = null;
  let desk = null;
  let screen = 0;
  let lost = address;
  const over = Promise.withResolvers();
  const say = (message) => connection?.send(JSON.stringify(message));

  // screen tells the page whether it still shows the same one.
  const greet = () =>
    say(desk ? { state: "active", address: lost, typed, screen } : { state: "starting" });

  function attach(next) {
    if (next === connection) return greet();
    if (connection) release("replaced");
    connection = next;
    greet();
  }
  function release(reason) {
    const gone = connection;
    connection = null;
    leftAt = clock();
    gone?.close(reason);
  }
  function finish(reason) {
    if (result) return;
    result = reason;
    if (connection) say({ state: "over", reason });
    release("over");
    over.resolve();
  }

  // For an end that nobody chose.
  function expire(reason) {
    if (result) return;
    finish(reason);
    if (acted) expired();
  }

  // Show the screen until the takeover ends, also if Selkies does not last.
  async function serve(browser, starts = deskLimit) {
    if (result) return;
    const next = starts > 0 && (await browser.desk());
    if (!next) return expire(acted ? "lost" : "failed");
    desk = next;
    screen += 1;
    greet();
    await Promise.race([over.promise, next.ended]);
    desk = null;
    // The page has to load the next screen again.
    if (!result) greet();
    // The agent must not go on while the owner's connection still works.
    await next.end();
    await serve(browser, starts - 1);
  }

  return {
    attach,
    say,
    over: () => result !== null,
    holds: (other) => other === connection,
    detach(other) {
      if (other === connection) release("left");
    },
    finish,
    // Returns whether the lost page opens again.
    open() {
      if (!desk || !lost || result) return false;
      lost = null;
      usedAt = clock();
      open();
      return true;
    },
    // One request of the owner's page to Selkies. The public Worker has checked
    // the login, which ends at until.
    async desk(path, { upgrade, until }) {
      if (!desk || result) return missing();
      const { ask, closing } = desk;
      if (!upgrade) return ask(path);
      const { status, webSocket } = await ask(path, { Upgrade: "websocket" });
      if (!webSocket) return new Response(null, { status: status === 101 ? 502 : status });
      return joinDesk(webSocket, {
        until,
        closing,
        heard(message) {
          if (result) return false;
          const input = inputOf(message);
          if (!input) return passes(message);
          usedAt = clock();
          acted ||= input.acted;
          if (input.typed && !typed) say({ typed: true });
          typed ||= input.typed;
          return true;
        },
      });
    },
    // Returns whether the browser should have come to rest by now.
    check(now) {
      if (result) return true;
      if (startedAt === null) return preparedAt !== null && now - preparedAt >= prepareLimit;
      const late =
        now - startedAt >= wholeLimit ||
        now - usedAt >= unusedLimit ||
        (!connection && now - leftAt >= awayLimit);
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
      startedAt = clock();
      usedAt = startedAt;
      leftAt = startedAt;
      open = () => browser.open(address).catch(ignore);
      await serve(browser);
      // The site still asks for a person if nobody did anything.
      const personNeeded = ["late", "failed"].includes(result) && !acted;
      if (result === "returned" || personNeeded)
        return { failed: false, personNeeded, tabs: await browser.quiet() };
      // The task ends. A browser that no longer answers must not cost the logins.
      return { stopped: true, tabs: [] };
    },
  };
}
