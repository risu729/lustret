import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { test, vi } from "vitest";
import { watchMemory } from "./memory.ts";
import { streamOf } from "./test-streams.ts";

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
    stdout: streamOf(texts.map((text) => new TextEncoder().encode(text))),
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

test("the last words of the guest count, also after its end", async () => {
  let say: ReadableStreamDefaultController<Uint8Array>;
  const { lease, lines, pending } = watched(async () => ({
    exitCode: Promise.resolve(0),
    stdout: new ReadableStream({
      start(controller) {
        say = controller;
      },
    }),
    stdin: new WritableStream(),
  }));
  await turn();
  const tell = (text: string) => say.enqueue(new TextEncoder().encode(text));
  tell("16 32 7950 0\n");
  lease.abort();
  await turn();
  tell("512 1024 7950 1\n");
  say.close();
  await Promise.all(pending);
  assert.deepEqual(lines, [["memory used", { used: 512, filled: 1024, total: 7950, killed: 1 }]]);
});

test("a Container that has ended already holds nothing up", async () => {
  const lines = [];
  const pending = [];
  watchMemory({
    container: { exec: () => assert.fail("The Container has ended") },
    signal: AbortSignal.abort(),
    waitUntil: (work) => pending.push(work),
    log: (...line) => lines.push(line),
  });
  await Promise.all(pending);
  assert.deepEqual(lines, []);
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

// guest/supervisor/src/memory.rs has the tests of what it measures.
test("the guest measures until it is stopped", async (t) => {
  const heard = Promise.withResolvers<void>();
  let code = null;
  const { lines, pending, watch } = watched(async (argv) => {
    assert(argv.includes("--reuid=10004") && argv.includes("--bounding-set=-all"));
    assert.deepEqual(argv.slice(-2), ["/opt/lustret/role", "memory"]);
    const script = "echo 16 32 7950 0; cat; exit 0";
    const child = spawn("/bin/sh", ["-c", script], { stdio: ["pipe", "pipe", "inherit"] });
    t.onTestFinished(() => void child.kill(9));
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
  assert.deepEqual(lines, [["memory used", { used: 16, filled: 32, total: 7950, killed: 0 }]]);
});
