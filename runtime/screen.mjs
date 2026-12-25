// Selkies that keeps ending by itself, or does not start.
const restartLimit = 4;

// Keep Selkies running beside a browser, so that its owner can look at any time.
// open starts one and resolves to null if that failed. changed is called when
// the screen has come or gone.
export function keepScreen({ open, changed }) {
  let current = null;
  // Tells the pages of the owner whether they still show the same one.
  let number = 0;
  let opening = null;
  let stopped = false;

  function start(restarts = 0) {
    async function next() {
      // Without a page nobody can use a screen whose end is not confirmed.
      const opened = await (stopped ? null : open().catch(() => null));
      opening = null;
      current = opened;
      if (opened) number += 1;
      changed();
      if (opened) replace(opened, restarts);
      return opened !== null;
    }
    opening = next();
    return opening;
  }
  async function replace(opened, restarts) {
    await opened.ended;
    if (current !== opened) return;
    current = null;
    if (restarts < restartLimit) start(restarts + 1);
    changed();
  }
  async function end() {
    await opening;
    const old = current;
    current = null;
    if (old) changed();
    await old?.end();
  }

  return {
    current: () => current,
    number: () => (current ? number : null),
    // Whether it is gone for good, unless somebody asks for it again.
    failed: () => !current && !opening,
    ready: async () => current !== null || (opening ?? start()),
    // Fails if the old one might still run.
    async renew() {
      await end();
      return start();
    },
    async stop() {
      stopped = true;
      await end();
    },
  };
}
