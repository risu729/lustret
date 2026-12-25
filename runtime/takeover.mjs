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
// The supervisor ends a view after a longer line.
const wishLimit = 60 * 1024;
// One frame of a large page has far less.
const lineLimit = 16 * 1024 * 1024;
// These change nothing in a page, and neither does a move of the mouse. After any
// other one the agent could read what the owner did.
const harmless = new Set(["ack", "tab"]);
const wishes = new Set([
  ...harmless,
  "go",
  "text",
  "compose",
  "key",
  "mouse",
  "wheel",
  "dialog",
  "pick",
]);

const ignore = () => {};
const missing = () => new Response(null, { status: 404 });

async function readLines(stream, take) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let parts = [];
  let length = 0;
  for await (const chunk of stream) {
    const lines = decoder.decode(chunk, { stream: true }).split("\n");
    parts.push(lines.shift());
    length += parts.at(-1).length;
    if (length > lineLimit) throw new Error("Oversized view");
    for (const line of lines) {
      take(parts.join(""));
      parts = [line];
      length = line.length;
    }
  }
}

// The time in which the owner acts in the browser of a task instead of the
// agent. It passes messages between one connection to the owner's page and the
// supervisor, and neither logs nor stores them. expired is called when the owner
// has done something but did not come back. address is the page on which the agent
// asked. A restarted browser has lost it, so the owner can open it again. title is
// the title of its tab, which the page shows first.
//
// A lost connection or view never fails the browser. The owner's page connects
// again and goes on.
export function takeover({ clock, expired, address, title }) {
  let connection = null;
  let arrived = Promise.withResolvers();
  let left = Promise.withResolvers();
  let forward = null;
  let open = null;
  let acted = false;
  // The page warns its owner before the agent can read that.
  let typed = false;
  let preparedAt = null;
  let startedAt = null;
  let usedAt;
  let leftAt;
  let result = null;
  // Selkies, if it runs. Otherwise the page shows the older view.
  let desk = null;
  const over = Promise.withResolvers();
  const say = (message) => connection?.send(JSON.stringify(message));

  const greet = () =>
    say(
      startedAt === null
        ? { state: "starting" }
        : { state: "active", address, title, typed, desk: desk !== null },
    );

  function attach(next) {
    if (next === connection) return greet();
    if (connection) release("replaced");
    connection = next;
    left = Promise.withResolvers();
    arrived.resolve();
    greet();
  }
  function release(reason) {
    const gone = connection;
    connection = null;
    leftAt = clock();
    arrived = Promise.withResolvers();
    left.resolve();
    gone?.close(reason);
  }
  function finish(reason) {
    if (result) return;
    result = reason;
    if (connection) say({ state: "over", reason });
    release("over");
    over.resolve();
  }

  // Until the connection, the view or the whole takeover ends.
  async function show(view) {
    const input = view.stdin.getWriter();
    input.closed.catch(ignore);
    const to = connection;
    forward = (text) => input.write(new TextEncoder().encode(`${text}\n`)).catch(ignore);
    const lost = readLines(view.stdout, (line) => to?.send(line)).then(ignore, ignore);
    await Promise.race([left.promise, lost]);
    forward = null;
    if (to === connection) release("lost");
    await view.end();
  }
  async function serve(browser) {
    if (result) return;
    await Promise.race([arrived.promise, over.promise]);
    if (connection && !result) {
      const view = await browser.view().catch(ignore);
      if (view) await show(view);
      else release("lost");
    }
    await serve(browser);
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
    open() {
      if (!forward || !address) return;
      usedAt = clock();
      open();
    },
    wish(text) {
      let entries;
      try {
        entries = Object.entries(JSON.parse(text));
      } catch {
        return;
      }
      const [[kind, value] = []] = entries;
      if (!forward || entries.length !== 1 || !wishes.has(kind)) return;
      if (new TextEncoder().encode(text).length > wishLimit || text.includes("\n")) return;
      if (kind !== "ack") usedAt = clock();
      acted ||= !harmless.has(kind) && value?.type !== "move";
      typed ||=
        ["text", "compose"].includes(kind) ||
        (value?.name?.length === 1 && !value.ctrl) ||
        Boolean(value?.text ?? value?.value);
      forward(text);
    },
    // One request of the owner's page to Selkies. The public Worker has checked
    // the login, which ends at until.
    async desk(path, { upgrade, until }) {
      if (!desk || result) return missing();
      if (!upgrade) return desk.ask(path);
      const { status, webSocket } = await desk.ask(path, { Upgrade: "websocket" });
      if (!webSocket) return new Response(null, { status: status === 101 ? 502 : status });
      return joinDesk(webSocket, {
        until,
        closing: desk.closing,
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
      finish("late");
      if (acted) expired();
      return true;
    },
    // Takes the place of a script. Resolves once the browser is ready for one.
    async run(browser, stopping) {
      stopping.addEventListener("abort", () => finish("closed"), { once: true });
      if (stopping.aborted) finish("closed");
      preparedAt = clock();
      // A capture of an earlier script would read what the owner sends.
      await browser.quiet();
      if (!result) desk = await browser.desk().catch(() => null);
      startedAt = clock();
      usedAt = startedAt;
      leftAt = startedAt;
      greet();
      open = () => browser.open(address).catch(ignore);
      await serve(browser);
      // The agent must not go on while the owner's connection still works.
      await desk?.end();
      // The site still asks for a person if nobody did anything.
      const personNeeded = result === "late" && !acted;
      if (result === "returned" || personNeeded)
        return { failed: false, personNeeded, tabs: await browser.quiet() };
      // The task ends. A browser that no longer answers must not cost the logins.
      return { stopped: true, tabs: [] };
    },
  };
}
