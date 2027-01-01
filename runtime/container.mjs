import { startBrowser } from "./browser-run.mjs";
import { openDesk } from "./desk.mjs";
import { watchMemory } from "./memory.mjs";
import { mountFiles } from "./mount.mjs";
import { moveProfile, profileLoan } from "./move.mjs";
import { Refusal } from "./refusal.mjs";
import { keepScreen } from "./screen.mjs";
import { lastPage, openPage, openTabs, quietTabs, runScript } from "./script.mjs";

// Every program starts through exec. This one only keeps the container up.
const entrypoint = ["/usr/bin/sleep", "infinity"];
const ignore = () => {};

// The other side of moveProfile: lend the profile of an old copy and never
// start Chrome.
export const lendProfile = (container, instance) =>
  profileLoan(container, { instance, entrypoint, enableInternet: false });
export async function stopContainer(container) {
  if (container.running) await container.destroy();
  if (container.running) throw new Error("Unconfirmed guest shutdown");
}

// The guest of one Durable Object, on the container that belongs to it. See
// session for what start, snapshot and stop must guarantee.
//
// connect registers the network. Without it nothing in the container reaches one.
// install adds managed Pateat before Chrome starts. record gets the
// complete files of the task after each script. lender gives an object that can
// lend a profile once. log notes a failure that the browser survives. No inactivity
// timeout is set. An object that leaves memory has lost its browser, so its
// container should stop early.
export function containerGuest({
  container,
  image,
  instance,
  connect,
  install,
  record,
  lender,
  log = ignore,
}) {
  // A copy contains the image it was made from. Remember which one, so that no
  // restore brings an outdated Chrome back after an update.
  const digest = /@(sha256:[0-9a-f]{64})$/u.exec(image)[1];
  return {
    async start({ launch, lease, waitUntil, begin, changed }) {
      lease.throwIfAborted();
      const [id, from] = launch.kind === "restore" ? launch.snapshot.split(" ") : [];
      const outdated = id !== undefined && from !== digest;
      // A copy of this image has already failed to start several times then.
      const hopeless = launch.optional && !outdated;
      // This throws if an earlier container still runs. Nothing waits before it,
      // so a stop during a slow start cannot come first.
      container.start({
        ...(id === undefined || outdated || hopeless ? { image } : { containerSnapshot: { id } }),
        instance,
        entrypoint,
        enableInternet: false,
      });
      // A dropped exec can look like a clean end of its output. The container's
      // own end must therefore end the run as well.
      const gone = new AbortController();
      const end = () => gone.abort();
      container.monitor().then(end, end);
      const signal = AbortSignal.any([lease, gone.signal]);
      const memory = watchMemory({ container, signal, waitUntil, log });
      const lost = Promise.withResolvers();
      lost.promise.catch(ignore);
      const lose = () => lost.reject(new Error("Lost container"));
      signal.addEventListener("abort", lose, { once: true });
      let emptied = Boolean(hopeless);
      // A copy that is only slow to move still has its logins, so do not give it up. A
      // second try has less time, so the first one tells.
      let slow = null;
      async function reachable() {
        if (outdated)
          emptied = !(await moveProfile({
            container,
            signal,
            lender,
            snapshot: id,
            waitUntil,
            failed(error, times, late) {
              slow ??= late;
              log("profile not moved", { ...times, error });
            },
            moved: (more) => log("profile moved", more),
          }));
        if (emptied && (slow || !launch.optional)) throw new Error("Unavailable logins");
        await connect({ container, signal });
      }
      // Nobody has used this browser yet, so a failure costs nothing, also if Chrome
      // has started. A saved copy waits for the next try then, unless the caller can
      // go on without it.
      function refuse(error) {
        const final = lease.aborted || (launch.optional && !slow);
        if (!final && id !== undefined) throw new Refusal("logins_unavailable", { cause: error });
        throw error;
      }
      await Promise.race([lost.promise, reachable()])
        .finally(() => signal.removeEventListener("abort", lose))
        .catch(refuse);
      // Chrome needs all of these, but none of them needs another. Selkies looks
      // for the files only when a page asks for them.
      const prepared = Promise.all([
        mountFiles({ container, signal, record, log }),
        install({ container, signal }),
      ]);
      prepared.catch(ignore);
      let files;
      // The screen also ends with its browser, and then another try fails at once.
      function unseen(error) {
        if (!signal.aborted) log("screen not started", { error });
      }
      async function open() {
        try {
          const desk = await openDesk({ container, signal });
          if (!desk) unseen(true);
          return desk;
        } catch (error) {
          unseen(error);
          throw error;
        }
      }
      const screen = keepScreen({ open, changed, waitUntil });
      // Chrome leaves its file dialogs to Selkies only if that runs already. A
      // browser without it still serves the agent. Chrome starts right after this.
      async function attend() {
        [[files]] = await Promise.all([prepared, screen.ready()]);
        signal.throwIfAborted();
        await begin(emptied);
      }
      const browser = await startBrowser({ container, lease: signal, waitUntil, attend }).catch(
        refuse,
      );
      return {
        ...browser,
        screen,
        async run(input, stop) {
          const outcome = await files.during(
            runScript({ container, lease: signal, input, stop }),
            stop,
          );
          // The outcome of the script is known, whatever happens to its files. A
          // caller that stopped it does not wait for them.
          if (!outcome.stopped) await files.report();
          return outcome;
        },
        open: (url) => openPage({ container, lease: signal }, url),
        lastPage: () => lastPage({ container, lease: signal }),
        quiet: () => quietTabs({ container, lease: signal }),
        report: () => files.report(),
        async close() {
          await files.close();
          // Nobody has its password any more.
          await screen.stop().catch(ignore);
          await browser.close();
          // Nothing but the entrypoint runs while the copy is made.
          await memory.stop();
        },
        async clear(domain) {
          const cleared = await browser.clear(domain);
          return { cleared, tabs: await openTabs({ container, lease: signal }) };
        },
      };
    },
    async snapshot() {
      const { id } = await container.snapshotContainer();
      return `${id} ${digest}`;
    },
    stop: () => stopContainer(container),
  };
}
