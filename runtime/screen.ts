// Selkies that keeps ending by itself, or does not start.
const restartLimit = 4;

interface Opened {
  /** Resolves if it ends by itself. */
  ended: Promise<unknown>;
  end(): Promise<void>;
}
interface Options<Desk> {
  open: () => Promise<Desk | null>;
  changed: () => void;
  waitUntil: (work: Promise<unknown>) => void;
}
// Keep Selkies running beside a browser, so that its owner can look at any time.
// open starts one and resolves to null if that failed. changed is called when
// the screen has come or gone.
export function keepScreen<Desk extends Opened>({ open, changed, waitUntil }: Options<Desk>) {
  let current: Desk | null = null;
  // Tells the pages of the owner whether they still show the same one.
  let number = 0;
  // The owner has given the browser back, so this one ends soon.
  let retired = false;
  let opening: Promise<boolean> | null = null;
  let stopped = false;
  let restarts = 0;

  function start() {
    async function next() {
      // Without a page nobody can use a screen whose end is not confirmed.
      const opened = await (stopped ? null : open().catch(() => null));
      opening = null;
      current = opened;
      retired = false;
      if (opened) number += 1;
      changed();
      if (opened) replace(opened);
      return opened !== null;
    }
    opening = next();
    waitUntil(opening);
    return opening;
  }
  async function replace(opened: Desk) {
    await opened.ended;
    if (current !== opened) return;
    current = null;
    if (restarts < restartLimit) start();
    restarts += 1;
    changed();
  }
  async function end(): Promise<void> {
    if (opening) {
      await opening;
      // Another one can start as soon as this one has.
      return end();
    }
    const old = current;
    current = null;
    if (old) changed();
    await old?.end();
  }

  return {
    current: () => current,
    // Null without one that lasts, so that no page loads it in vain.
    number: () => (current && !retired ? number : null),
    retire() {
      retired = true;
    },
    // Whether it is gone for good, unless somebody asks for it again.
    failed: () => !current && !opening,
    async ready() {
      restarts = 0;
      return current !== null || (opening ?? start());
    },
    // Fails if the old one might still run. Resolves once the new one has
    // started or failed: without it, a file dialog of a script would stay open.
    async renew() {
      await end();
      restarts = 0;
      await start();
    },
    async stop() {
      stopped = true;
      await end();
    },
  };
}

/** What the owner sees of one browser. */
export type Screen<Desk extends Opened> = ReturnType<typeof keepScreen<Desk>>;
