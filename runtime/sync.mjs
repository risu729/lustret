// Carry the files of the task between the disk of its Container and the bucket.
// Chrome and every script use plain local folders, so nothing of this can hold
// them up.
import { openFiles } from "./guest.mjs";

const fetchLimit = 60_000;
const storeLimit = 20_000;
// A task can end right after a large download.
const lastStoreLimit = 2 * 60_000;
const endLimit = 10_000;
const ignore = () => {};
const folder = "out/";

// Whether work has ended in time. stop ends the wait as well.
async function within(limit, work, stop = null) {
  const late = Promise.withResolvers();
  const end = () => late.resolve(false);
  const timer = setTimeout(end, limit);
  if (stop?.aborted) end();
  stop?.addEventListener("abort", end, { once: true });
  try {
    return await Promise.race([work.then(() => true), late.promise]);
  } finally {
    clearTimeout(timer);
    stop?.removeEventListener("abort", end);
  }
}

// wanted gives the paths of every file that the task should find here. record gets
// the name, size and version of every file that the bucket has confirmed to the
// guest, and the names of those that are gone. log notes what can cost a file.
export function syncFiles({ container, signal, wanted, record, log = ignore }) {
  // What has been here in this Container, and what is on its way.
  const here = new Set();
  const asked = new Set();
  const running = new Set();
  // The end of the browser is no failure of its files.
  function note(message, more) {
    if (!signal.aborted) log(message, more);
  }

  async function run(order) {
    const { stdin, stdout, exitCode } = await openFiles(container, signal);
    const input = stdin.getWriter();
    input.closed.catch(ignore);
    // The guest gives up once this ends.
    const one = { exit: exitCode.catch(ignore), end: () => input.close().catch(ignore) };
    running.add(one);
    try {
      input.write(new TextEncoder().encode(`${JSON.stringify(order)}\n`)).catch(ignore);
      const [code, text] = await Promise.all([exitCode, new Response(stdout).text()]);
      if (code !== 0) throw new Error("Unavailable files");
      return JSON.parse(text);
    } finally {
      running.delete(one);
      one.end();
    }
  }

  async function fetchNew() {
    const paths = wanted().filter((path) => !here.has(path) && !asked.has(path));
    if (!paths.length) return;
    for (const path of paths) asked.add(path);
    try {
      const { files, failed } = await run({ fetch: paths });
      for (const path of files) here.add(path);
      if (failed) note("files not fetched", { files: failed, error: true });
    } catch (error) {
      note("files not fetched", { error });
    } finally {
      for (const path of paths) asked.delete(path);
    }
  }
  // An earlier browser of the task can have left files. They must be here before a
  // script looks for them, and before Chrome could give away their names.
  let earlier = fetchNew();

  async function store() {
    const before = [...here].filter((path) => path.startsWith(folder));
    const { files, failed } = await run({ store: {} });
    if (failed) note("files not stored", { files: failed, error: true });
    const found = new Set(files.map(({ name }) => folder + name));
    const gone = before.filter((path) => !found.has(path));
    for (const path of found) here.add(path);
    for (const path of gone) here.delete(path);
    await record(
      files,
      gone.map((path) => path.slice(folder.length)),
    );
  }
  // One at a time. A second one would send the same files again.
  let storing = null;
  let late = false;
  function startStore() {
    storing ??= store()
      .catch((error) => note("files not stored", { error }))
      .finally(() => {
        storing = null;
        late = false;
      });
    return storing;
  }

  return {
    // Before a script, so that it finds what the client has uploaded. Nothing waits
    // twice for the same files.
    async ready(stop) {
      const works = Promise.all([earlier, fetchNew()]);
      earlier = null;
      if (!(await within(fetchLimit, works, stop)) && !stop.aborted)
        note("files not fetched", { error: new Error("Late files") });
    },
    // After a late one, do not hold every reply until it ends.
    async store() {
      if (!late) late = !(await within(storeLimit, startStore())) && storing !== null;
    },
    // Call while Chrome still runs, so that only what has just been downloaded can be
    // lost. Nothing of this runs in the guest afterwards.
    async close() {
      const last = Promise.resolve(storing).then(startStore);
      if (!(await within(lastStoreLimit, last)))
        note("files not stored", { error: new Error("Late files") });
      const left = [...running];
      for (const { end } of left) end();
      await within(endLimit, Promise.all(left.map(({ exit }) => exit)));
    },
    // Call once Chrome has ended and before a copy of the disk is made. The next task
    // with this profile must not find the files of this one, so a failure counts.
    async clear() {
      if (!(await within(endLimit, run({ clear: {} })))) throw new Error("Unavailable files");
    },
  };
}
