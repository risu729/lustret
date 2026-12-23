import { openMount, openReport, openUnmount } from "./guest.mjs";

const mountLimit = 15_000;
// Most files are stored when a script ends. A later report finds the others.
const reportLimit = 20_000;
const lastReportLimit = 120_000;
const unmountLimit = 30_000;
const ignore = () => {};

async function succeeded(opening) {
  const process = await opening;
  if ((await process.exitCode) !== 0) throw new Error("Unavailable files");
}

// Mount the files of the task in a started container. record gets the name and
// size of every complete file that the storage has confirmed to the guest.
export async function mountFiles({ container, signal, record }) {
  const run = new AbortController();
  const process = await openMount(container, AbortSignal.any([signal, run.signal]));
  const exited = process.exitCode.catch(ignore);

  async function report(limit) {
    const stop = AbortSignal.any([signal, AbortSignal.timeout(limit)]);
    const guest = await openReport(container, stop);
    const [code, text] = await Promise.all([guest.exitCode, new Response(guest.stdout).text()]);
    if (code !== 0) throw new Error("Unavailable files");
    await record(
      text
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    );
  }

  await report(mountLimit);
  return {
    report: () => report(reportLimit),
    // Call after Chrome has stopped. A copy of the disk must not contain the
    // mount. Files that the storage did not confirm stay unlisted, because a
    // lost download is better than a lost login.
    async close() {
      await report(lastReportLimit).catch(ignore);
      const stop = AbortSignal.any([signal, AbortSignal.timeout(unmountLimit)]);
      await succeeded(openUnmount(container, stop));
      const late = Promise.withResolvers();
      const timer = setTimeout(late.resolve, unmountLimit);
      await Promise.race([exited, late.promise]);
      clearTimeout(timer);
      run.abort();
    },
  };
}
