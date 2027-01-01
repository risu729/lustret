// A Container snapshot starts only the image that it was made from. After an
// image update, take Chrome's profile out of the old one instead. An object has
// only one Container, so another object lends the profile and this one receives it.
import { openProfile } from "./guest.mjs";

const ignore = () => {};
// Right after an update both images have to be fetched first. A move that comes too
// late costs the logins in the end, so leave it enough time. The start of a
// restored browser has seven minutes in total.
const moveLimit = 5 * 60_000;
export const loanLimit = moveLimit + 30_000;
const discardLimit = 10_000;

async function finished(process) {
  if ((await process.exitCode) !== 0) throw new Error("Unavailable profile");
}

// What a step prints. list gives the names, kinds, modes, sizes and links of all
// files that move, as one digest.
async function output(container, step, signal) {
  const process = await openProfile(container, step, signal);
  const [text] = await Promise.all([new Response(process.stdout).text(), finished(process)]);
  return text;
}

// Runs in the lending object. Chrome never starts in this Container.
export function profileLoan(container, options) {
  const signal = AbortSignal.timeout(loanLimit);
  let reading;
  return {
    async open(id) {
      // Nothing waits before this start, and the object refuses a loan after its
      // end. So an earlier stop cannot miss it.
      container.start({ containerSnapshot: { id }, ...options });
      container.monitor().catch(ignore);
      const process = await openProfile(container, "pack", signal);
      reading = finished(process);
      reading.catch(ignore);
      return process.stdout;
    },
    // tar can miss a file, or the Container can end, while the archive still
    // looks complete. Only the exit code tells.
    async check() {
      await reading;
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
}) {
  const work = AbortSignal.any([signal, AbortSignal.timeout(limit)]);
  const late = Promise.withResolvers();
  late.promise.catch(ignore);
  work.addEventListener("abort", () => late.reject(new Error("Late profile")), { once: true });
  const within = (wait) => Promise.race([wait, late.promise]);

  async function copy(source, times) {
    let last = Date.now();
    function passed(step) {
      const now = Date.now();
      times[step] = now - last;
      last = now;
    }
    const archive = await within(source.lend(snapshot));
    passed("lent");
    // From here on, end only after tar. It must not write while its files are
    // deleted.
    const writing = await within(openProfile(container, "unpack", signal));
    passed("ready");
    const sent = archive.pipeTo(writing.stdin, { signal: work }).catch((error) => {
      // A broken archive does not end tar.
      writing.kill(9);
      throw error;
    });
    // Late or broken archives also end tar, so their error says more than its own.
    const ends = await Promise.allSettled([sent, finished(writing)]);
    passed("copied");
    const broken = ends.find(({ status }) => status === "rejected");
    if (broken) throw new Error("Broken archive", { cause: broken.reason });
    const [theirs, ours] = await within(
      Promise.all([source.checkLoan(), output(container, "list-new", work)]),
    );
    passed("checked");
    if (theirs !== ours) throw new Error("Incomplete profile");
    const size = await output(container, "keep", signal);
    return size === "" ? null : Number(size);
  }

  async function attempt(left) {
    const source = lender();
    const times = {};
    try {
      const size = await copy(source, times);
      moved({ size, ...times });
      return true;
    } catch (error) {
      failed(error, times, work.aborted && !signal.aborted && times.lent !== undefined);
      signal.throwIfAborted();
      const patience = AbortSignal.timeout(discardLimit);
      const expired = Promise.withResolvers();
      patience.addEventListener("abort", () => expired.reject(new Error("Late cleanup")));
      await Promise.race([
        openProfile(container, "discard", AbortSignal.any([signal, patience])).then(finished),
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
