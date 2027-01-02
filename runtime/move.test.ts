import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { test, type TestContext } from "vitest";
import { moveProfile, profileLoan } from "./move.ts";
import { streamOf } from "./test-streams.ts";

// A Container whose guest commands run here, with its own home directory.
interface Changes {
  change?: (step: string, process: any, argv?: any) => any;
}
async function guest(t: TestContext, { change = (_step, process) => process }: Changes = {}) {
  const home = await mkdtemp(join(tmpdir(), "lustret-move-"));
  t.onTestFinished(() => rm(home, { recursive: true, force: true }));
  const started = [];
  const steps = [];
  const container = {
    start: (options) => started.push(options),
    monitor: () => new Promise(() => {}),
    async exec(argv, { signal }) {
      signal.throwIfAborted();
      assert(argv.includes("--reuid=10001") && argv.includes("--bounding-set=-all"));
      const script = argv.at(-1).replaceAll("/home/guest", home);
      // What reads the files ahead of tar is no step of its own.
      const [step] =
        /\btar -C\b/u.exec(script) ??
        /\b(?:tar|dd|cat|mkdir|find|mv|rm -rf)\b/u.exec(
          script.replace(/\(find.*?&/u, "").replace("rm -f ", ""),
        );
      steps.push(step);
      const child = spawn("/bin/bash", ["-c", script], { stdio: ["pipe", "pipe", "ignore"] });
      // Nobody reads the rest of a refused archive, so tar would wait for ever.
      t.onTestFinished(() => {
        child.stdout.destroy();
        child.kill(9);
      });
      const process = {
        exitCode: new Promise((resolve) => {
          child.on("close", (code) => resolve(code ?? 137));
        }),
        stdout: Readable.toWeb(child.stdout),
        stdin: Writable.toWeb(child.stdin),
        kill: (code) => child.kill(code),
      };
      return change(step, process);
    },
  };
  return { container, home, profile: join(home, "profile"), started, steps };
}

async function filled(t: TestContext, options?: Changes) {
  const old = await guest(t, options);
  await mkdir(join(old.profile, "Default", "Local Storage"), { recursive: true });
  await chmod(old.profile, 0o700);
  await writeFile(join(old.profile, "Default", "Cookies"), "synthetic ".repeat(100_000));
  await writeFile(join(old.profile, "Default", "Local Storage", "a\nb"), "", { mode: 0o640 });
  await symlink("nowhere", join(old.profile, "link"));
  return old;
}

// What Chrome fills again, and a directory of a site that only has such a name.
async function cached({ profile }) {
  await Promise.all(
    ["Default/Cache/Cache_Data", "Default/Code Cache/js", "Default/IndexedDB/Default/Cache"].map(
      async (name) => {
        await mkdir(join(profile, name), { recursive: true });
        await writeFile(join(profile, name, "data"), "synthetic");
      },
    ),
  );
}

async function read({ profile }) {
  const names = await readdir(profile, { recursive: true });
  const found = names.toSorted().map(async (name) => {
    const { mode } = await stat(join(profile, name)).catch(() => ({ mode: undefined }));
    const contents = await readFile(join(profile, name), "utf8").catch(({ code: why }) => why);
    return [name, mode, contents];
  });
  return Promise.all(found);
}

function lending({ container }, faults: object = {}) {
  const loan = profileLoan(container, { instance: "basic" });
  const calls = [];
  return {
    calls,
    async lend(id) {
      calls.push("lend");
      return loan.open(id);
    },
    loanSize: () => loan.size(),
    loanPart: (part) => loan.part(part),
    checkLoan: () => loan.check(),
    async endLoan() {
      calls.push("end");
      throw new Error("synthetic");
    },
    ...faults,
  };
}

async function move(target, source, options: Record<string, any> = {}) {
  const { signal = new AbortController().signal, ...more } = options;
  const pending = [];
  const waitUntil = (work) => pending.push(work);
  const { container } = target;
  const lender = () => source;
  // The timer of AbortSignal.timeout does not keep Node running.
  const awake = setInterval(() => {}, 1000);
  try {
    return await moveProfile({ container, signal, lender, snapshot: "old", waitUntil, ...more });
  } finally {
    clearInterval(awake);
    await Promise.all(pending);
  }
}

test("a profile moves with its files, modes and links", async (t) => {
  const old = await filled(t);
  const target = await guest(t);
  const source = lending(old);
  assert.equal(await move(target, source), true);
  assert.deepEqual(old.started, [{ containerSnapshot: { id: "old" }, instance: "basic" }]);
  assert.deepEqual(await readdir(target.home), ["profile"]);
  const moved = await read(target);
  assert.equal(moved.length, 5);
  assert.deepEqual(moved, await read(old));
  assert.deepEqual(source.calls, ["lend", "end"]);
});

test("the caches of Chrome stay behind", async (t) => {
  const old = await filled(t);
  await cached(old);
  const target = await guest(t);
  const told = [];
  assert.equal(await move(target, lending(old), { moved: (more) => told.push(more) }), true);
  const names = (await readdir(target.profile, { recursive: true })).toSorted();
  assert.deepEqual(names, [
    "Default",
    "Default/Cookies",
    "Default/IndexedDB",
    "Default/IndexedDB/Default",
    "Default/IndexedDB/Default/Cache",
    "Default/IndexedDB/Default/Cache/data",
    "Default/Local Storage",
    "Default/Local Storage/a\nb",
    "link",
  ]);
  const [{ size, ...times }] = told;
  assert(size >= 1 && size <= 3, `${size}`);
  assert.deepEqual(Object.keys(times), [
    "lent",
    "packed",
    "ready",
    "copied",
    "unpacked",
    "checked",
  ]);
  assert(Object.values<number>(times).every((ms) => Number.isSafeInteger(ms) && ms >= 0));
});

test("a large archive comes in parts at once", async (t) => {
  const old = await filled(t);
  await writeFile(join(old.profile, "Default", "large"), randomBytes(20 * 1024 * 1024));
  const target = await guest(t);
  const source = lending(old);
  const parts = [];
  const { loanPart } = source;
  source.loanPart = (part) => {
    parts.push(part);
    return loanPart(part);
  };
  assert.equal(await move(target, source), true);
  assert.deepEqual(await read(target), await read(old));
  assert.deepEqual(await readdir(target.home), ["profile"]);
  assert.equal(parts.length, 16);
  assert(parts.every(({ from }, index) => from === index * parts[0].size));
  const { size } = await stat(`${old.profile}.tar`);
  assert.equal(parts.at(-1).from + parts.at(-1).size, size);
});

// A stream can end early and look complete.
test("a part that was cut is not a file full of zeros", async (t) => {
  const old = await filled(t);
  await writeFile(join(old.profile, "large"), Buffer.alloc(4 * 1024 * 1024));
  const target = await guest(t);
  const source = lending(old);
  const { loanPart } = source;
  source.loanPart = ({ from, size }) => loanPart({ from, size: from === 1024 * 1024 ? 512 : size });
  const told = [];
  const failed = (error) => told.push(error.message);
  assert.equal(await move(target, source, { failed }), false);
  assert.deepEqual(told, ["Broken archive", "Broken archive"]);
  assert.deepEqual(await readdir(target.home), []);
});

// The archive begins and never ends. The limit leaves a busy machine time for the steps before.
const stuck = (step, process) =>
  step === "dd" ? { ...process, stdout: new ReadableStream({}) } : process;
test("a copy that takes too long says so", { timeout: 20_000 }, async (t) => {
  const target = await guest(t);
  const told = [];
  const failed = (error, times, slow) =>
    told.push([error.message, error.cause.name, Object.keys(times), slow]);
  const source = lending(await filled(t, { change: stuck }));
  assert.equal(await move(target, source, { limit: 3_000, failed }), false);
  assert.deepEqual(told, [
    ["Broken archive", "TimeoutError", ["lent", "packed", "ready", "copied"], true],
  ]);
});

// tar gets no further until something kills it.
const hang = (step, process) => {
  if (step !== "tar -C") return process;
  const ended = Promise.withResolvers<void>();
  // The real process must have ended too, or it still writes what the move deletes.
  const kill = (code) => {
    process.kill(code);
    ended.resolve(process.exitCode.then(() => 137));
  };
  return { ...process, exitCode: ended.promise, kill };
};
test("a copy whose unpacking takes too long says so", { timeout: 20_000 }, async (t) => {
  const target = await guest(t, { change: hang });
  const told = [];
  const failed = ({ cause }, _times, slow) => told.push([cause.name, slow]);
  assert.equal(await move(target, lending(await filled(t)), { limit: 3_000, failed }), false);
  assert.deepEqual(told, [["TimeoutError", true]]);
  assert.deepEqual(await readdir(target.home), []);
});

test("one broken part ends the others at once", { timeout: 10_000 }, async (t) => {
  const old = await filled(t);
  await writeFile(join(old.profile, "large"), randomBytes(4 * 1024 * 1024));
  const target = await guest(t);
  const first = lending(old);
  let asked = 0;
  first.loanPart = async () => {
    asked += 1;
    if (asked !== 2) return new ReadableStream({});
    return streamOf([Promise.reject(new Error("synthetic"))]);
  };
  const sources = [first, lending(old)];
  const told = [];
  const failed = ({ cause }, _times, slow) => told.push([cause.message, slow]);
  const lender = () => sources.shift();
  assert.equal(await move(target, null, { failed, lender }), true);
  assert.deepEqual(told, [["synthetic", false]]);
  assert.deepEqual(await read(target), await read(old));
});

test("a process that starts after the end writes nothing", { timeout: 10_000 }, async (t) => {
  const old = await filled(t);
  const target = await guest(t);
  const { exec } = target.container;
  target.container.exec = async (argv, options) => {
    if (argv.at(-1).includes("exec cat")) await sleep(800);
    return exec(argv, options);
  };
  assert.equal(await move(target, lending(old), { limit: 400 }), false);
  await sleep(600);
  assert.deepEqual(await readdir(target.home), []);
});

test("an old copy that cannot be read is not just slow", { timeout: 10_000 }, async (t) => {
  const target = await guest(t);
  const told = [];
  const failed = (_error, _times, slow) => told.push(slow);
  const silent = lending(await filled(t), { lend: () => new Promise(() => {}) });
  assert.equal(await move(target, silent, { limit: 50, failed }), false);
  const incomplete = lending(await filled(t), { checkLoan: async () => "other" });
  assert.equal(await move(target, incomplete, { failed }), false);
  assert.deepEqual(told, [false, false, false]);
});

test("a short failure is tried once more", async (t) => {
  const old = await filled(t);
  const target = await guest(t);
  const inner = lending(old);
  let tries = 0;
  const source = {
    ...inner,
    async lend(id) {
      tries += 1;
      if (tries === 1) throw new Error("synthetic");
      return inner.lend(id);
    },
  };
  assert.equal(await move(target, source), true);
  assert.deepEqual(inner.calls, ["end", "lend", "end"]);
  assert.deepEqual(await read(target), await read(old));
});

test("a profile in place counts, also if its size is unknown", async (t) => {
  const old = await filled(t);
  const target = await guest(t);
  const { exec } = target.container;
  target.container.exec = (argv, options) =>
    exec([...argv.slice(0, -1), argv.at(-1).replace("du -sm", "false")], options);
  const told = [];
  assert.equal(await move(target, lending(old), { moved: ({ size }) => told.push(size) }), true);
  assert.deepEqual(told, [null]);
  assert.deepEqual(await read(target), await read(old));
});

test("a new Container that never answers is no place to go on in", async (t) => {
  const old = await filled(t);
  const target = await guest(t);
  target.container.exec = () => Promise.reject(new Error("synthetic"));
  await assert.rejects(move(target, lending(old)), { message: "synthetic" });
});

const code = (wanted, step) => (found, process) =>
  found === step ? { ...process, exitCode: process.exitCode.then(() => wanted) } : process;
const broken = (step, process) => {
  if (step !== "dd") return process;
  let first = true;
  const cut = new TransformStream({
    transform(chunk, controller) {
      if (first) controller.enqueue(chunk);
      else controller.error(new Error("synthetic"));
      first = false;
    },
  });
  return { ...process, stdout: process.stdout.pipeThrough(cut) };
};
const failures: Record<string, [Changes, object?, number?]> = {
  "a copy that does not start": [{}, { lend: () => Promise.reject(new Error("synthetic")) }],
  "an old Container that never answers": [{}, { lend: () => new Promise(() => {}) }, 50],
  "a check that never answers": [{}, { checkLoan: () => new Promise(() => {}) }, 500],
  "a file that the old side could not read": [{ change: code(1, "tar") }],
  "an archive that the old side could not read": [{ change: code(1, "dd") }],
  "an old Container that ended": [
    {
      change: (step, process) =>
        step === "dd" ? { ...process, exitCode: Promise.reject(new Error("synthetic")) } : process,
    },
  ],
  "a different list of files": [{}, { checkLoan: async () => "other" }],
  "a broken archive": [{ change: broken }],
};
for (const [what, [options, faults, limit]] of Object.entries(failures))
  test(`${what} leaves nothing behind`, { timeout: 10_000 }, async (t) => {
    const target = await guest(t);
    const source = lending(await filled(t, options), faults);
    assert.equal(await move(target, source, { limit }), false);
    assert.deepEqual(await readdir(target.home), []);
    assert.equal(source.calls.at(-1), "end");
  });

test("a profile that Chrome did not close stays behind", async (t) => {
  const old = await filled(t);
  await symlink("host-1", join(old.profile, "SingletonLock"));
  const target = await guest(t);
  assert.equal(await move(target, lending(old)), false);
  assert.deepEqual(await readdir(target.home), []);
});

test("a lost task never starts with an empty profile", { timeout: 10_000 }, async (t) => {
  const target = await guest(t);
  const lease = new AbortController();
  const source = lending(await filled(t), { lend: () => new Promise(() => {}) });
  const moving = move(target, source, { signal: lease.signal });
  lease.abort(new Error("lost"));
  await assert.rejects(moving, /lost/u);
  assert.deepEqual(source.calls, ["end"]);
  assert.deepEqual(target.steps, []);
});

test("files that cannot be deleted stop the start", async (t) => {
  const target = await guest(t, { change: code(1, "rm -rf") });
  const source = lending(await filled(t), { checkLoan: async () => "other" });
  await assert.rejects(move(target, source), /Unavailable profile/u);
});
