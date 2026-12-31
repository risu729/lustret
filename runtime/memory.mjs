import { openMemory } from "./guest.mjs";

const ignore = () => {};
const reported = /^(\d{1,9}) (\d{1,9}) (\d{1,9}) (-1|\d{1,9})$/u;
// Far more than one line has. The guest could send anything.
const longest = 1000;

// Log the most memory that a Container has used, once it ends. Cloudflare's own metrics
// count the files that Linux keeps in memory, which it would give up for a program. The
// guest tells each new peak at once, because a Container without memory can end without
// a last word. Nothing waits for this, and a failure only costs the line.
export async function watchMemory({ container, signal, log }) {
  let peak = null;
  let rest = "";
  function hear(text) {
    const lines = (rest + text).split("\n");
    rest = lines.pop().slice(-longest);
    const found = lines.map((line) => reported.exec(line)).findLast(Boolean);
    if (found) peak = found.slice(1).map(Number);
  }
  const ended = Promise.withResolvers();
  signal.addEventListener("abort", ended.resolve, { once: true });
  async function read() {
    const { stdin, stdout, exitCode } = await openMemory(container, signal);
    exitCode.catch(ignore);
    const decoder = new TextDecoder();
    for await (const chunk of stdout) hear(decoder.decode(chunk, { stream: true }));
    // The guest measures until its input ends, so this side has to keep it until here.
    await stdin.abort();
  }
  const reading = read().catch(ignore);
  // The output may stay open after the Container has gone.
  await Promise.race([reading, ended.promise]);
  signal.removeEventListener("abort", ended.resolve);
  if (!peak) return;
  const [used, filled, total, killed] = peak;
  log("memory used", { used, filled, total, killed: killed < 0 ? null : killed });
}
