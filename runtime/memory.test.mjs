import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { test, vi } from "vitest";
import { watchMemory } from "./memory.mjs";

// Everything that a synthetic Container needs to be watched.
function watched(exec) {
  const lines = [];
  const pending = [];
  const lease = new AbortController();
  const watch = watchMemory({
    container: { exec },
    signal: lease.signal,
    waitUntil: (work) => pending.push(work),
    log: (...line) => lines.push(line),
  });
  return { lease, lines, pending, watch };
}
const turn = () =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

// What the log gets from a guest that sends these texts and then ends.
async function logged(...texts) {
  const { lease, lines, pending } = watched(async () => ({
    exitCode: Promise.resolve(0),
    stdout: ReadableStream.from(texts.map((text) => new TextEncoder().encode(text))),
    stdin: new WritableStream(),
  }));
  await turn();
  // The Container still runs.
  assert.deepEqual(lines, []);
  lease.abort();
  await Promise.all(pending);
  return lines;
}

test("the last whole line counts, wherever the output is cut", async () => {
  const line = { used: 512, filled: 1024, total: 7950, killed: 2 };
  assert.deepEqual(await logged("16 32 7950 0\n512 10", "24 7950 2\n528 10"), [
    ["memory used", line],
  ]);
});

test("a kernel that does not count its kills is no zero", async () => {
  assert.deepEqual(await logged("16 32 7950 -1\n"), [
    ["memory used", { used: 16, filled: 32, total: 7950, killed: null }],
  ]);
});

test("nothing else from the guest reaches the log", async () => {
  assert.deepEqual(await logged("https://example.com 1 2 3\n", "x".repeat(5000)), []);
  assert.deepEqual(await logged(), []);
});

test("a guest that cannot measure fails nothing", async () => {
  const { lines, pending, watch } = watched(() => Promise.reject(new Error("synthetic")));
  await watch.stop();
  await Promise.all(pending);
  assert.deepEqual(lines, []);
});

test("a guest that does not stop holds nothing up for long", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { watch } = watched(() => new Promise(() => {}));
  const stopping = watch.stop();
  const early = await Promise.race([stopping.then(() => "stopped"), turn()]);
  assert.equal(early, undefined);
  vi.advanceTimersByTime(2000);
  await stopping;
});

// The real script, on the memory of this machine.
test(
  "the guest tells new peaks until it is stopped",
  { skip: process.platform !== "linux" },
  async (t) => {
    const heard = Promise.withResolvers();
    let code = null;
    const { lines, pending, watch } = watched(async (argv) => {
      assert(argv.includes("--reuid=10004") && argv.includes("--bounding-set=-all"));
      const child = spawn("/bin/bash", ["-c", argv.at(-1)], { stdio: ["pipe", "pipe", "inherit"] });
      t.onTestFinished(() => child.kill(9));
      child.stdout.once("data", heard.resolve);
      const exitCode = new Promise((resolve) => {
        child.on("close", (found) => {
          code = found;
          resolve(found);
        });
      });
      const [stdout, stdin] = [Readable.toWeb(child.stdout), Writable.toWeb(child.stdin)];
      return { exitCode, stdout, stdin };
    });
    await heard.promise;
    await turn();
    assert.deepEqual(lines, []);
    await watch.stop();
    // It has ended before a copy of the disk can be made.
    assert.equal(code, 0);
    await Promise.all(pending);
    assert.equal(lines.length, 1);
    const [[message, { used, filled, total, killed }]] = lines;
    assert.equal(message, "memory used");
    assert(used > 0 && used <= total && filled > 0 && filled <= total);
    assert(killed === null || killed >= 0);
  },
);
