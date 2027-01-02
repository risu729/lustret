// Carry the files of the task between the disk of its Container and the bucket.
// Chrome and every script use plain local folders, so nothing of this can hold
// them up.
import type { Log } from "../mcp/log.ts";
import type { Stored } from "./files.ts";
import { type Executor, openFiles } from "./guest.ts";

const fetchLimit = 60_000;
const storeLimit = 20_000;
// A task can end right after a large download.
const lastStoreLimit = 2 * 60_000;
const endLimit = 10_000;
const ignore = () => {};
const folder = "out/";

// Whether work has ended in time. stop ends the wait as well.
async function within(limit: number, work: Promise<unknown>, stop: AbortSignal | null = null) {
  const late = Promise.withResolvers<false>();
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

async function* linesOf(stream: ReadableStream<Uint8Array>) {
  let rest = "";
  for await (const text of stream.pipeThrough(new TextDecoderStream())) {
    const lines = (rest + text).split("\n");
    rest = lines.pop() ?? "";
    yield* lines;
  }
}

interface Options {
  container: Executor;
  signal: AbortSignal;
  wanted: () => string[];
  record: (files: Stored[], gone: string[]) => Promise<void>;
  log?: Log;
}
type Order = { fetch: string[] } | { store: object } | { clear: object };
interface Settled {
  path: string;
  state: "here" | "missing" | "failed" | "stored";
  bytes: number;
  etag: string;
}
type Settle = (file: Settled) => void;
// What the guest does in one run, and what it tells of each file.
//
// wanted gives the paths of every file that the task should find here. record gets
// the name, size and version of every file that the bucket has confirmed to the
// guest, and the names of those that are gone. log notes what can cost a file.
export function syncFiles({ container, signal, wanted, record, log = ignore }: Options) {
  // What has been here in this Container, and what is on its way.
  const here = new Set<string>();
  const asked = new Set<string>();
  const running = new Set<{ ended: Promise<void>; end: () => void }>();
  // Nothing may run in the guest any more, except what deletes the files.
  let closed = false;
  // The end of the browser is no failure of its files.
  function note(message: string, more: Parameters<Log>[1]) {
    if (!signal.aborted) log(message, more);
  }

  // settled gets each file as soon as the guest knows what has become of it. The
  // guest gives up once stopped resolves.
  async function give(order: Order, settled: Settle, stopped: Promise<void>) {
    const { stdin, stdout, exitCode } = await openFiles(container, signal);
    const input = stdin.getWriter();
    input.closed.catch(ignore);
    const end = () => input.close().catch(ignore);
    stopped.then(end);
    try {
      input.write(new TextEncoder().encode(`${JSON.stringify(order)}\n`)).catch(ignore);
      async function read() {
        for await (const line of linesOf(stdout)) settled(JSON.parse(line));
      }
      const [code] = await Promise.all([exitCode, read()]);
      if (code !== 0) throw new Error("Unavailable files");
    } finally {
      end();
    }
  }
  function run(order: Order, settled: Settle = ignore) {
    const stop = Promise.withResolvers<void>();
    const work = give(order, settled, stop.promise);
    const one = { ended: work.catch(ignore), end: () => stop.resolve() };
    running.add(one);
    one.ended.then(() => running.delete(one));
    return { ...one, work };
  }

  async function fetchNew() {
    const paths = wanted().filter((path) => !here.has(path) && !asked.has(path));
    if (!paths.length || closed) return;
    for (const path of paths) asked.add(path);
    let failed = 0;
    try {
      await run({ fetch: paths }, ({ path, state }) => {
        // The client can send a missing upload while this still gets a large file.
        asked.delete(path);
        if (state === "failed") failed += 1;
        // A listed file that the bucket has lost leaves the list with the next store.
        else if (state === "here" || path.startsWith(folder)) here.add(path);
      }).work;
      if (failed) note("files not fetched", { files: failed, error: true });
    } catch (error) {
      note("files not fetched", { error });
      for (const path of paths) asked.delete(path);
    }
  }
  // An earlier browser of the task can have left files. They should be here before a
  // script looks for them.
  let earlier: Promise<void> | null = fetchNew();

  // What the guest has stored and the task does not know yet, by name.
  const fresh = new Map<string, Stored>();
  let recording = Promise.resolve();
  function recordFresh(gone: string[] = []) {
    const files = [...fresh.values()].toSorted((a, b) => (a.name < b.name ? -1 : 1));
    fresh.clear();
    async function send() {
      try {
        const missing = gone.map((path) => path.slice(folder.length));
        await record(files, missing);
        for (const path of gone) here.delete(path);
      } catch (error) {
        // The next store finds all of it again.
        note("files not stored", { error });
      }
    }
    if (files.length || gone.length) recording = recording.then(send);
    return recording;
  }

  async function store() {
    if (closed) return;
    const before = [...here].filter((path) => path.startsWith(folder));
    const found = new Set<string>();
    let failed = 0;
    try {
      await run({ store: {} }, ({ path, state, bytes, etag }) => {
        // An earlier version of a file that failed is still in the bucket.
        if (state !== "missing") found.add(path);
        if (state === "failed") failed += 1;
        if (state !== "stored") return;
        here.add(path);
        const name = path.slice(folder.length);
        fresh.set(name, { name, bytes, etag });
      }).work;
      if (failed) note("files not stored", { files: failed, error: true });
      const gone = before.filter((path) => !found.has(path));
      await recordFresh(gone);
    } catch (error) {
      note("files not stored", { error });
      await recordFresh();
    }
  }
  // One at a time. A second one would send the same files again.
  let storing: Promise<void> | null = null;
  let late = false;
  function startStore() {
    storing ??= store().finally(() => {
      storing = null;
      late = false;
    });
    return storing;
  }

  async function cleared() {
    const { work, end } = run({ clear: {} });
    const done = work.then(
      () => true,
      () => false,
    );
    const inTime = await within(endLimit, done);
    end();
    return inTime && done;
  }

  return {
    // Before a script, so that it finds what the client has uploaded. Nothing waits
    // twice for the same files.
    async ready(stop: AbortSignal) {
      const works = Promise.all([earlier, fetchNew()]);
      earlier = null;
      if (!(await within(fetchLimit, works, stop)) && !stop.aborted)
        note("files not fetched", { error: new Error("Late files") });
    },
    // After a late one, do not hold every reply until it ends. The smaller files are
    // on the list meanwhile.
    async store() {
      if (!late) late = !(await within(storeLimit, startStore())) && storing !== null;
      if (late) await within(endLimit, recordFresh());
    },
    // Call while Chrome still runs, so that only what has just been downloaded can be
    // lost. Nothing of this runs in the guest afterwards.
    async close() {
      const last = Promise.resolve(storing).then(startStore);
      const done = await within(lastStoreLimit, last);
      closed = true;
      if (!done) note("files not stored", { error: new Error("Late files") });
      const left = [...running];
      for (const { end } of left) end();
      await within(endLimit, Promise.all(left.map(({ ended }) => ended)));
      await within(endLimit, recordFresh());
    },
    // Call once Chrome has ended and before a copy of the disk is made. The next task
    // with this profile must not find the files of this one, so a failure counts. It
    // would cost the logins, so try twice.
    async clear() {
      if (!(await cleared()) && !(await cleared())) throw new Error("Unavailable files");
    },
  };
}
