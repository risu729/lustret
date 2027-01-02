import type { Log } from "../mcp/log.ts";
import { startBrowser } from "./browser-run.ts";
import { openDesk } from "./desk.ts";
import type { TaskFiles } from "./files.ts";
import { watchMemory } from "./memory.ts";
import { type Lender, moveProfile, profileLoan } from "./move.ts";
import { Refusal } from "./refusal.ts";
import { keepScreen } from "./screen.ts";
import { type Input, lastPage, openPage, openTabs, quietTabs, runScript } from "./script.ts";
import { syncFiles } from "./sync.ts";
import type { Launch } from "./temporary-task.ts";

// Every program starts through exec. This one only keeps the container up.
const entrypoint = ["/usr/bin/sleep", "infinity"];
const ignore = () => {};

// The other side of moveProfile: lend the profile of an old copy and never
// start Chrome.
export const lendProfile = (container: Container, instance: ContainerStartResources) =>
  profileLoan(container, { instance, entrypoint, enableInternet: false });
export async function stopContainer(container: Container) {
  if (container.running) await container.destroy();
  if (container.running) throw new Error("Unconfirmed guest shutdown");
}

interface Started {
  container: Container;
  /** Aborts once the run has ended. */
  signal: AbortSignal;
}
interface Options {
  container: Container;
  image: string;
  instance: ContainerStartResources;
  connect: (started: Started) => Promise<void>;
  install: (started: Started) => Promise<void>;
  files: Pick<TaskFiles, "wanted" | "record">;
  lender: () => Lender;
  log?: Log;
}
interface Start {
  launch: Launch;
  lease: AbortSignal;
  waitUntil: (work: Promise<unknown>) => void;
  begin: (emptied: boolean) => Promise<void>;
  changed: () => void;
}
export type Guest = ReturnType<typeof containerGuest>;
export type Browser = Awaited<ReturnType<Guest["start"]>>;
// The guest of one Durable Object, on the container that belongs to it. See
// session for what start, snapshot and stop must guarantee.
//
// connect registers the network. Without it nothing in the container reaches one.
// install adds managed Pateat before Chrome starts. files knows the files of the
// task. lender gives an object that can lend a profile once. log notes a failure
// that the browser survives. No inactivity timeout is set. An object that leaves
// memory has lost its browser, so its container should stop early.
export function containerGuest({
  container,
  image,
  instance,
  connect,
  install,
  files: kept,
  lender,
  log = ignore,
}: Options) {
  // A copy contains the image it was made from. Remember which one, so that no
  // restore brings an outdated Chrome back after an update.
  const digest = /@(sha256:[0-9a-f]{64})$/u.exec(image)?.[1];
  if (!digest) throw new Error("Invalid image");
  return {
    async start({ launch, lease, waitUntil, begin, changed }: Start) {
      lease.throwIfAborted();
      const [id, from] = launch.kind === "restore" ? launch.snapshot.split(" ") : [];
      const outdated = id !== undefined && from !== digest;
      const optional = launch.kind === "restore" && launch.optional;
      // A copy of this image has already failed to start several times then.
      const hopeless = optional && !outdated;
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
      const lost = Promise.withResolvers<never>();
      lost.promise.catch(ignore);
      const lose = () => lost.reject(new Error("Lost container"));
      signal.addEventListener("abort", lose, { once: true });
      let emptied = Boolean(hopeless);
      // A copy that is only slow to move still has its logins, so do not give it up. A
      // second try has less time, so the first one tells.
      let slow: boolean | null = null;
      async function reachable() {
        if (outdated && id !== undefined)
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
        if (emptied && (slow || !optional)) throw new Error("Unavailable logins");
        await connect({ container, signal });
      }
      // Nobody has used this browser yet, so a failure costs nothing, also if Chrome
      // has started. A saved copy waits for the next try then, unless the caller can
      // go on without it.
      function refuse(error: unknown): never {
        const final = lease.aborted || (optional && !slow);
        if (!final && id !== undefined) throw new Refusal("logins_unavailable", { cause: error });
        throw error;
      }
      await Promise.race([lost.promise, reachable()])
        .finally(() => signal.removeEventListener("abort", lose))
        .catch(refuse);
      const files = syncFiles({
        container,
        signal,
        wanted: () => kept.wanted(),
        record: (...args) => kept.record(...args),
        log,
      });
      const installed = install({ container, signal });
      installed.catch(ignore);
      // The screen also ends with its browser, and then another try fails at once.
      function unseen(error: unknown) {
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
        await Promise.all([installed, screen.ready()]);
        signal.throwIfAborted();
        await begin(emptied);
      }
      const browser = await startBrowser({ container, lease: signal, waitUntil, attend }).catch(
        refuse,
      );
      return {
        ...browser,
        screen,
        async run(input: Input, stop: AbortSignal) {
          await files.ready(stop);
          const outcome = await runScript({ container, lease: signal, input, stop });
          // The outcome of the script is known, whatever happens to its files. A
          // caller that stopped it does not wait for them.
          if (!outcome.stopped) await files.store();
          return outcome;
        },
        open: (url: string) => openPage({ container, lease: signal }, url),
        lastPage: () => lastPage({ container, lease: signal }),
        quiet: () => quietTabs({ container, lease: signal }),
        report: () => files.store(),
        keep: () => files.close(),
        async close() {
          await files.close();
          // Nobody has its password any more.
          await screen.stop().catch(ignore);
          await browser.close();
          await files.clear();
          // Nothing but the entrypoint runs while the copy is made.
          await memory.stop();
        },
        async clear(domain: string) {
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
