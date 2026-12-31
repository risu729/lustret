import { openMemory } from "./guest.mjs";

const ignore = () => {};
const reported = /^(\d{1,9}) (\d{1,9}) (\d{1,9}) (-1|\d{1,9})$/u;
// Far more than one line has. The guest could send anything.
const longest = 1000;

// Time for the guest to see the end of its input.
const stopLimit = 2000;

// Log the most memory that a Container has used, once stop is called or the Container
// ends. Cloudflare's own metrics seem to count the files that Linux keeps in memory,
// which it would give up for a program. The guest tells each new peak at once, because
// a Container without memory can end without a last word. A failure only costs the line.
export function watchMemory({ container, signal, waitUntil, log }) {
  let peak = null;
  let rest = "";
  function hear(text) {
    const lines = (rest + text).split("\n");
    rest = lines.pop().slice(-longest);
    const found = lines.map((line) => reported.exec(line)).findLast(Boolean);
    if (found) peak = found.slice(1).map(Number);
  }
  const over = Promise.withResolvers();
  signal.addEventListener("abort", over.resolve, { once: true });
  async function read(stdout) {
    const decoder = new TextDecoder();
    for await (const chunk of stdout) hear(decoder.decode(chunk, { stream: true }));
  }
  async function watch() {
    const { stdin, stdout, exitCode } = await openMemory(container, signal);
    exitCode.catch(ignore);
    read(stdout).catch(ignore);
    // The guest measures until its input ends, so keep that until here. The output can
    // end earlier or never.
    await over.promise;
    stdin.close().catch(ignore);
    await exitCode;
  }
  const watching = watch().catch(ignore);
  async function report() {
    await over.promise;
    signal.removeEventListener("abort", over.resolve);
    if (!peak) return;
    const [used, filled, total, killed] = peak;
    log("memory used", { used, filled, total, killed: killed < 0 ? null : killed });
  }
  waitUntil(report());
  return {
    // Resolves once nothing measures any more, or after a short time.
    async stop() {
      over.resolve();
      const late = Promise.withResolvers();
      const timer = setTimeout(late.resolve, stopLimit);
      await Promise.race([watching, late.promise]);
      clearTimeout(timer);
    },
  };
}
