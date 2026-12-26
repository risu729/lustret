import {
  directories,
  openFind,
  openLook,
  openMount,
  openMountKill,
  openReport,
  openUnmount,
} from "./guest.mjs";

const mountLimit = 15_000;
// Most files are stored when a script ends. A later report finds the others.
const reportLimit = 20_000;
const lastReportLimit = 60_000;
const unmountLimit = 15_000;
// While a script runs. The mount itself gives up a request after 30 seconds and
// sends it again, so one or two lost ones are no reason to end it.
const lookInterval = 20_000;
const lookLimit = 70_000;
// A script that has to stop gets 30 seconds, or the browser is given up.
const hurriedLimit = 10_000;
const ignore = () => {};
const never = () => new Promise(ignore);
const gone = () => {
  throw new Error("Unavailable files");
};
const sleep = (limit) =>
  new Promise((resolve) => {
    setTimeout(resolve, limit);
  });

// No process can be stopped while the mount waits for a storage that does not
// answer, not even with SIGKILL. Never wait for its exit without a limit.
async function within(limit, work) {
  const late = Promise.withResolvers();
  const timer = setTimeout(() => late.reject(new Error("Unavailable files")), limit);
  try {
    return await Promise.race([work, late.promise]);
  } finally {
    clearTimeout(timer);
  }
}

// Mount the files of the task in a started container. record gets the name and
// size of every complete file that the storage has confirmed to the guest. log
// notes what costs the task a file.
export async function mountFiles({ container, signal, record, log = ignore }) {
  const mount = () =>
    Promise.all(
      Object.keys(directories).map(async (name) => {
        const { exitCode } = await openMount(container, name, signal);
        // A lost exec says nothing about the mount itself.
        return { name, exited: exitCode.catch(ignore), died: exitCode.catch(never) };
      }),
    );
  let mounts = await mount();

  // Changes with every kill of the mounts.
  let kills = 0;
  async function read() {
    const before = kills;
    const guest = await openReport(container, signal);
    const [code, text] = await Promise.all([guest.exitCode, new Response(guest.stdout).text()]);
    // A report during a kill lacks files that are still there.
    if (code !== 0 || kills !== before) throw new Error("Unavailable files");
    await record(
      text
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    );
  }

  // One report at a time. A second one would only wait for the same storage.
  let pending = null;
  let late = false;
  async function report(limit) {
    pending ??= read().finally(() => {
      pending = null;
      late = false;
    });
    pending.catch(ignore);
    try {
      await within(limit, pending);
    } catch (error) {
      late = pending !== null;
      throw error;
    }
  }

  async function unmount(name, ...options) {
    const guest = await openUnmount(container, name, signal, options);
    if ((await guest.exitCode) !== 0) throw new Error("Unavailable files");
  }
  // A report skips every file that it cannot open any more, so none may count
  // that ran at the same time.
  async function kill() {
    kills += 1;
    try {
      const { exitCode } = await openMountKill(container, signal);
      await exitCode;
    } finally {
      kills += 1;
    }
  }

  // Detaching one that is gone already fails too, but no copy would contain it.
  async function detach({ name }) {
    await unmount(name, "--lazy").catch(async (error) => {
      const { exitCode } = await openFind(container, name, signal);
      if ((await exitCode) !== 1) throw error;
    });
  }
  // Fails unless the mount lives and answers in time. If the look itself does not
  // start, that says nothing about the mount.
  async function answer({ name, died }, stopped) {
    const seen = openLook(container, name, signal)
      .then(({ exitCode }) => exitCode)
      .then(ignore, ignore);
    const hurried = stopped.then(() => sleep(hurriedLimit)).then(gone);
    await within(lookLimit, Promise.race([seen, died.then(gone), hurried]));
  }
  // Every call that waits for the old mounts fails at once, so the script can go
  // on. What they had not stored is lost. Both reach the storage in the same way,
  // and the one for out/ answers a look from what it knows.
  async function renew() {
    await within(unmountLimit, kill());
    await Promise.all(mounts.map((each) => within(unmountLimit, detach(each))));
    mounts = await within(mountLimit, mount());
  }
  let renewing = null;
  async function watch(until, stopped, next = stopped) {
    const early = await Promise.race([sleep(lookInterval), next.then(() => true)]);
    if (until.aborted) return;
    await Promise.all(mounts.map((each) => answer(each, stopped))).catch(async (error) => {
      if (until.aborted) return;
      if (!renewing) log("mount lost", { error });
      renewing ??= renew()
        .catch((failed) => log("mount not renewed", { error: failed }))
        .finally(() => {
          renewing = null;
        });
      await renewing;
    });
    await watch(until, stopped, early ? never() : next);
  }

  await report(mountLimit);
  return {
    // Resolves as work does. Without this, a mount that lost its storage would
    // block Chrome and every later script for good. A slow upload does not count:
    // the mount still answers other names meanwhile.
    async during(work, stop) {
      const done = new AbortController();
      const stopped = new Promise((resolve) => {
        if (stop.aborted) resolve();
        stop.addEventListener("abort", resolve, { once: true });
      });
      watch(done.signal, stopped).catch(ignore);
      try {
        return await work;
      } finally {
        done.abort();
      }
    },
    // After a late report, do not hold every reply until it ends.
    async report() {
      if (!late) await report(reportLimit).catch((error) => log("files not listed", { error }));
    },
    // Call before Chrome stops. A mount that no longer answers would keep Chrome
    // from exiting, and a copy of the disk must not contain the mount. What the
    // storage has not confirmed by then is lost. A lost download is better than
    // a lost login.
    async close() {
      await renewing;
      if (!late) await report(lastReportLimit).catch((error) => log("files not listed", { error }));
      const tried = await Promise.allSettled(
        mounts.map(({ name }) => within(unmountLimit, unmount(name))),
      );
      const left = mounts.filter((_, index) => tried[index].status === "rejected");
      // The others still write what is left, such as an unfinished download.
      const ended = mounts.filter((each) => !left.includes(each)).map(({ exited }) => exited);
      const stuck = await within(unmountLimit, Promise.all(ended)).then(
        () => false,
        () => true,
      );
      if (!left.length && !stuck) return;
      log("files unmounted by force", { error: true });
      await within(unmountLimit, kill());
      await Promise.all(left.map((each) => within(unmountLimit, detach(each))));
    },
  };
}
