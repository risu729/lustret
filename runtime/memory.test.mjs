import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { test } from "node:test";
import { watchMemory } from "./memory.mjs";

// What the log gets from a guest that sends these texts and then ends.
async function logged(...texts) {
  const lines = [];
  const container = {
    exec: async () => ({
      exitCode: Promise.resolve(0),
      stdout: ReadableStream.from(texts.map((text) => new TextEncoder().encode(text))),
      stdin: new WritableStream(),
    }),
  };
  const { signal } = new AbortController();
  await watchMemory({ container, signal, log: (...line) => lines.push(line) });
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
  const lines = [];
  const container = { exec: () => Promise.reject(new Error("synthetic")) };
  const { signal } = new AbortController();
  await watchMemory({ container, signal, log: (...line) => lines.push(line) });
  assert.deepEqual(lines, []);
});

// The real script, on the memory of this machine.
test(
  "the guest tells new peaks until its Container ends",
  { skip: process.platform !== "linux" },
  async (t) => {
    const lines = [];
    const lease = new AbortController();
    const heard = Promise.withResolvers();
    let ended;
    const container = {
      async exec(argv) {
        assert(argv.includes("--reuid=10004") && argv.includes("--bounding-set=-all"));
        const child = spawn("/bin/bash", ["-c", argv.at(-1)], {
          stdio: ["pipe", "pipe", "inherit"],
        });
        t.after(() => child.kill(9));
        child.stdout.once("data", heard.resolve);
        ended = new Promise((resolve) => {
          child.on("close", resolve);
        });
        const [stdout, stdin] = [Readable.toWeb(child.stdout), Writable.toWeb(child.stdin)];
        return { exitCode: ended, stdout, stdin };
      },
    };
    const log = (...line) => lines.push(line);
    const watching = watchMemory({ container, signal: lease.signal, log });
    await heard.promise;
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    assert.deepEqual(lines, []);
    lease.abort();
    await watching;
    const [[message, { used, filled, total, killed }]] = lines;
    assert.equal(message, "memory used");
    assert(used > 0 && used <= total && filled > 0 && filled <= total);
    assert(killed === null || killed >= 0);
  },
);
