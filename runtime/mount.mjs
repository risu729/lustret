import { directories, openMount, openMountKill, openReport, openUnmount } from "./guest.mjs";

const mountLimit = 15_000;
// Most files are stored when a script ends. A later report finds the others.
const reportLimit = 20_000;
const lastReportLimit = 60_000;
const unmountLimit = 15_000;
const ignore = () => {};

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
// size of every complete file that the storage has confirmed to the guest.
export async function mountFiles({ container, signal, record }) {
  const mounts = await Promise.all(
    Object.keys(directories).map(async (name) => {
      const { exitCode } = await openMount(container, name, signal);
      return { name, exited: exitCode.catch(ignore) };
    }),
  );

  async function read() {
    const guest = await openReport(container, signal);
    const [code, text] = await Promise.all([guest.exitCode, new Response(guest.stdout).text()]);
    if (code !== 0) throw new Error("Unavailable files");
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
  const kill = async () => (await openMountKill(container, signal)).exitCode;

  await report(mountLimit);
  return {
    // After a late report, do not hold every reply until it ends.
    report: async () => late || report(reportLimit),
    // Call before Chrome stops. A mount that no longer answers would keep Chrome
    // from exiting, and a copy of the disk must not contain the mount. What the
    // storage has not confirmed by then is lost. A lost download is better than
    // a lost login.
    async close() {
      if (!late) await report(lastReportLimit).catch(ignore);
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
      await within(unmountLimit, kill());
      await Promise.all(left.map(({ name }) => within(unmountLimit, unmount(name, "--lazy"))));
    },
  };
}
