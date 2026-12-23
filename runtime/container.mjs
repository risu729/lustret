import { startBrowser } from "./browser-run.mjs";
import { runScript } from "./script.mjs";

// Every program starts through exec. This one only keeps the container up.
const entrypoint = ["/usr/bin/sleep", "infinity"];
const ignore = () => {};

// The guest of one Durable Object, on the container that belongs to it. See
// session for what start, snapshot and stop must guarantee.
//
// prepare registers the network and installs managed Pateat before Chrome
// starts. Without it nothing in the container reaches a network. No inactivity
// timeout is set. An object that leaves memory has lost its browser, so its
// container should stop early.
export function containerGuest({ container, image, instance, prepare }) {
  return {
    async start({ launch, lease, waitUntil }) {
      lease.throwIfAborted();
      // This throws if an earlier container still runs. Nothing waits before it,
      // so a stop during a slow start cannot come first.
      container.start({
        ...(launch.kind === "restore" ? { containerSnapshot: { id: launch.snapshot } } : { image }),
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
      const lost = Promise.withResolvers();
      lost.promise.catch(ignore);
      const lose = () => lost.reject(new Error("Lost container"));
      signal.addEventListener("abort", lose, { once: true });
      await Promise.race([lost.promise, prepare({ container, signal })]).finally(() =>
        signal.removeEventListener("abort", lose),
      );
      const browser = await startBrowser({ container, lease: signal, waitUntil });
      return {
        ...browser,
        run: (input, stop) => runScript({ container, lease: signal, input, stop }),
      };
    },
    // A restore starts the image that the copy was made from, even after an
    // update. The copy of an unnamed profile lasts for a day at most.
    async snapshot() {
      const { id } = await container.snapshotContainer();
      return id;
    },
    async stop() {
      if (container.running) await container.destroy();
      if (container.running) throw new Error("Unconfirmed guest shutdown");
    },
  };
}
