// A Container snapshot starts only the image that it was made from. After an
// image update, take Chrome's profile out of the old one instead. An object has
// only one Container, so another object lends the profile and this one receives it.
import { type Executor, openProfile, type Part, type Printing, type Step } from "./guest.ts";

/** The object that lends an old profile once. */
export interface Lender {
  lend(snapshot: string): Promise<unknown>;
  loanSize(): Promise<number>;
  loanPart(part: Part): Promise<ReadableStream<Uint8Array>>;
  checkLoan(): Promise<string>;
  endLoan(): Promise<unknown>;
}
/** How long each step took in ms, as far as a try came. */
type Times = Partial<
  Record<"lent" | "packed" | "ready" | "copied" | "unpacked" | "checked", number>
>;

const ignore = () => {};
// Right after an update both images have to be fetched first. A move that comes too
// late costs the logins in the end, so leave it enough time. The start of a
// restored browser has seven minutes in total.
const moveLimit = 5 * 60_000;
export const loanLimit = moveLimit + 30_000;
const discardLimit = 10_000;
// One stream between two places carried only about 4 MB/s, however fast both sides
// were. So send the archive as several streams at once.
const streams = 16;
const smallest = 1024 * 1024;

// Parts of the archive, each with its first byte and its size.
function partsOf(total: number): Part[] {
  const size = Math.max(Math.ceil(total / streams), smallest);
  return Array.from({ length: Math.ceil(total / size) }, (_, index) => ({
    from: index * size,
    size: Math.min(size, total - index * size),
  }));
}

async function finished(process: Pick<ExecProcess, "exitCode">) {
  if ((await process.exitCode) !== 0) throw new Error("Unavailable profile");
}

// Waits for all of them, and then throws the first error in this order.
async function allDone(works: Promise<unknown>[]) {
  const ends = await Promise.allSettled(works);
  const broken = ends.find((end) => end.status === "rejected");
  if (broken) throw broken.reason;
}

// What a process prints.
async function printed(process: Printing) {
  const [text] = await Promise.all([new Response(process.stdout).text(), finished(process)]);
  return text;
}

// list gives the names, kinds, modes, sizes and links of all files that move, as one
// digest.
const output = async (container: Executor, step: Step, signal: AbortSignal) =>
  printed(await openProfile(container, step, signal));

type Loan = Executor & Pick<Container, "start" | "monitor">;
type LoanOptions = Pick<ContainerStartupOptions, "entrypoint" | "enableInternet" | "instance">;
// Runs in the lending object. Chrome never starts in this Container.
export function profileLoan(container: Loan, options: LoanOptions) {
  const signal = AbortSignal.timeout(loanLimit);
  const sending: Promise<void>[] = [];
  let packing: Promise<string> | undefined;
  return {
    async open(id: string) {
      // Nothing waits before this start, and the object refuses a loan after its
      // end. So an earlier stop cannot miss it.
      container.start({ containerSnapshot: { id }, ...options });
      container.monitor().catch(ignore);
      packing = printed(await openProfile(container, "pack", signal));
      packing.catch(ignore);
    },
    // The size of the archive in bytes, once it is complete.
    async size() {
      const size = Number(await packing);
      if (!Number.isSafeInteger(size) || size <= 0) throw new Error("Unavailable profile");
      return size;
    },
    async part(part: Part) {
      const process = await openProfile(container, "send", signal, part);
      const sent = finished(process);
      sent.catch(ignore);
      sending.push(sent);
      return process.stdout;
    },
    // The Container can end while a stream still looks complete. Only the exit code
    // tells.
    async check() {
      await Promise.all(sending);
      return output(container, "list", signal);
    },
  };
}

// Resolves to whether the whole profile is in place. If not, nothing of it is
// left. Rejects if something might be. lender gives a new lending object for each try.
// failed gets the error of a try, and moved the size in MiB. Both get the times in ms
// that the steps took, as far as the try came. failed also gets whether the old copy
// could be read and only the time was too short.
export async function moveProfile({
  container,
  signal,
  lender,
  snapshot,
  waitUntil,
  failed = ignore,
  moved = ignore,
  limit = moveLimit,
}: {
  container: Executor;
  signal: AbortSignal;
  lender: () => Lender;
  snapshot: string;
  waitUntil: (work: Promise<unknown>) => void;
  failed?: (error: unknown, times: Times, late: boolean) => void;
  moved?: (more: Times & { size: number | null }) => void;
  limit?: number;
}) {
  const work = AbortSignal.any([signal, AbortSignal.timeout(limit)]);
  const late = Promise.withResolvers<never>();
  late.promise.catch(ignore);
  work.addEventListener("abort", () => late.reject(new Error("Late profile")), { once: true });
  const within = <Value>(wait: Promise<Value>) => Promise.race([wait, late.promise]);

  // Processes in this Container that came too late, with their ends.
  const strays: Promise<unknown>[] = [];
  // No process may write while its files are deleted, so stop one that comes after the
  // end of the wait.
  async function opened<Name extends Step>(step: Name, of?: Part | Part[]) {
    const opening = openProfile(container, step, signal, of);
    try {
      return await within(opening);
    } catch (error) {
      const stopped = opening.then((process) => {
        process.kill(9);
        return process.exitCode;
      });
      strays.push(stopped.catch(ignore));
      throw error;
    }
  }
  // The first part that breaks also ends the others.
  async function receive(source: Lender, part: Part, others: AbortController) {
    try {
      const stream = await within(source.loanPart(part));
      const writing = await opened("receive", part);
      const sending = { signal: AbortSignal.any([work, others.signal]) };
      const sent = stream.pipeTo(writing.stdin, sending).catch((error) => {
        // A broken stream does not end cat.
        writing.kill(9);
        throw error;
      });
      // Broken streams also end cat, so their error says more than its own.
      await allDone([sent, finished(writing)]);
    } catch (error) {
      others.abort(error);
      throw others.signal.reason;
    }
  }
  async function copy(source: Lender, times: Times) {
    let last = Date.now();
    function passed(step: keyof Times) {
      const now = Date.now();
      times[step] = now - last;
      last = now;
    }
    const archived = (step: keyof Times, works: Promise<unknown>[]) =>
      allDone(works)
        .catch((error) => {
          throw new Error("Broken archive", { cause: work.aborted ? work.reason : error });
        })
        .finally(() => passed(step));
    await within(source.lend(snapshot));
    passed("lent");
    const parts = partsOf(await within(source.loanSize()));
    passed("packed");
    await within(finished(await opened("make")));
    passed("ready");
    // From here on, end only after every process that writes.
    const others = new AbortController();
    await archived(
      "copied",
      parts.map((part) => receive(source, part, others)),
    );
    const unpacking = await opened("unpack", parts);
    const stop = () => unpacking.kill(9);
    work.addEventListener("abort", stop, { once: true });
    await archived("unpacked", [finished(unpacking)]).finally(() =>
      work.removeEventListener("abort", stop),
    );
    const [theirs, ours] = await within(
      Promise.all([source.checkLoan(), output(container, "list-new", work)]),
    );
    passed("checked");
    if (theirs !== ours) throw new Error("Incomplete profile");
    const size = await output(container, "keep", signal);
    return size === "" ? null : Number(size);
  }

  async function attempt(left: number): Promise<boolean> {
    const source = lender();
    const times: Times = {};
    try {
      const size = await copy(source, times);
      moved({ size, ...times });
      return true;
    } catch (error) {
      failed(error, times, work.aborted && !signal.aborted && times.lent !== undefined);
      signal.throwIfAborted();
      const patience = AbortSignal.timeout(discardLimit);
      const expired = Promise.withResolvers<never>();
      patience.addEventListener("abort", () => expired.reject(new Error("Late cleanup")));
      await Promise.race([
        Promise.all(strays)
          .then(() => openProfile(container, "discard", AbortSignal.any([signal, patience])))
          .then(finished),
        expired.promise,
      ]);
    } finally {
      // The lending object also stops on its own, if this fails.
      waitUntil(source.endLoan().catch(ignore));
    }
    // A short failure of the platform must not cost the logins.
    return left > 0 && !work.aborted && attempt(left - 1);
  }
  return attempt(1);
}
