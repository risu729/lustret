import { startBrowser } from "./browser-run.mjs";
import { mountFiles } from "./mount.mjs";
import { openPage, openTabs, quietTabs, runScript } from "./script.mjs";

// Every program starts through exec. This one only keeps the container up.
const entrypoint = ["/usr/bin/sleep", "infinity"];
const ignore = () => {};

// The guest of one Durable Object, on the container that belongs to it. See
// session for what start, snapshot and stop must guarantee.
//
// prepare registers the network and installs managed Pateat before Chrome
// starts. Without it nothing in the container reaches a network. record gets the
// complete files of the task after each script. No inactivity timeout is set. An object that leaves memory has lost its browser, so its
// container should stop early.
export function containerGuest({ container, image, instance, prepare, record }) {
  // A copy contains the image it was made from. Remember which one, so that no
  // restore brings an outdated Chrome back after an update.
  const digest = /@(sha256:[0-9a-f]{64})$/u.exec(image)[1];
  const accepts = (snapshot) => snapshot.split(" ")[1] === digest;
  function source({ kind, snapshot }) {
    if (kind !== "restore") return { image };
    if (!accepts(snapshot)) throw new Error("Outdated copy");
    return { containerSnapshot: { id: snapshot.split(" ")[0] } };
  }
  return {
    accepts,
    async start({ launch, lease, waitUntil, begin }) {
      lease.throwIfAborted();
      // This throws if an earlier container still runs. Nothing waits before it,
      // so a stop during a slow start cannot come first.
      container.start({
        ...source(launch),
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
      let files;
      async function ready() {
        await prepare({ container, signal });
        files = await mountFiles({ container, signal, record });
        await begin();
      }
      await Promise.race([lost.promise, ready()]).finally(() =>
        signal.removeEventListener("abort", lose),
      );
      const browser = await startBrowser({ container, lease: signal, waitUntil });
      return {
        ...browser,
        async run(input, stop) {
          const outcome = await runScript({ container, lease: signal, input, stop });
          // The outcome of the script is known, whatever happens to its files. A
          // caller that stopped it does not wait for them.
          if (!outcome.stopped) await files.report().catch(ignore);
          return outcome;
        },
        open: (url) => openPage({ container, lease: signal }, url),
        quiet: () => quietTabs({ container, lease: signal }),
        report: () => files.report().catch(ignore),
        async close() {
          await files.close();
          await browser.close();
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
    async stop() {
      if (container.running) await container.destroy();
      if (container.running) throw new Error("Unconfirmed guest shutdown");
    },
  };
}
