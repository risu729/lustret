import type { Log } from "../mcp/log.ts";
import { type Executor, openMemory } from "./guest.ts";

const ignore = () => {};
const reported = /^(\d{1,9}) (\d{1,9}) (\d{1,9}) (-1|\d{1,9})$/u;
// Far more than one line has. The guest could send anything.
const longest = 1000;

// Time for the guest to see the end of its input.
const stopLimit = 2000;
async function patiently(work: Promise<unknown>) {
  const late = Promise.withResolvers<void>();
  const timer = setTimeout(() => late.resolve(), stopLimit);
  await Promise.race([work, late.promise]);
  clearTimeout(timer);
}

interface Watched {
  container: Executor;
  signal: AbortSignal;
  waitUntil: (work: Promise<unknown>) => void;
  log: Log;
}
// Log the most memory that a Container has used, once stop is called or the Container
// ends. Cloudflare's own metrics seem to count the files that Linux keeps in memory,
// which it would give up for a program. The guest tells each new peak at once, because
// a Container without memory can end without a last word. A failure only costs the line.
export function watchMemory({ container, signal, waitUntil, log }: Watched) {
  let peak: RegExpExecArray | undefined;
  let rest = "";
  function hear(text: string) {
    const lines = (rest + text).split("\n");
    rest = lines.pop()?.slice(-longest) ?? "";
    peak = lines.map((line) => reported.exec(line)).findLast((found) => found !== null) ?? peak;
  }
  const over = Promise.withResolvers<void>();
  const end = () => over.resolve();
  signal.addEventListener("abort", end, { once: true });
  if (signal.aborted) end();
  async function read(stdout: ReadableStream<Uint8Array>) {
    const decoder = new TextDecoder();
    for await (const chunk of stdout) hear(decoder.decode(chunk, { stream: true }));
  }
  const opened = Promise.try(() => openMemory(container, signal));
  const reading = opened.then(({ stdout }) => read(stdout)).catch(ignore);
  async function watch() {
    const { stdin, exitCode } = await opened;
    exitCode.catch(ignore);
    // The guest measures until its input ends, so keep that until here. The output can
    // end earlier or never.
    await over.promise;
    stdin.close().catch(ignore);
    await exitCode;
  }
  const watching = watch().catch(ignore);
  async function report() {
    await over.promise;
    signal.removeEventListener("abort", end);
    // The last words of the guest can still be on their way.
    await patiently(reading);
    if (!peak) return;
    const [, used, filled, total, killed] = peak.map(Number);
    log("memory used", { used, filled, total, killed: killed === -1 ? null : killed });
  }
  waitUntil(report());
  return {
    // Resolves once nothing measures any more, or after a short time.
    async stop() {
      over.resolve();
      await patiently(watching);
    },
  };
}
