// Stand in for the Container of one task. Only for the throwaway sandbox of
// run.sh.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, readdirSync, readFileSync, readlinkSync, rmSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";

assert(process.getuid() !== 0 && process.cwd() === "/work");
assert.notEqual(readlinkSync("/proc/self/ns/net"), process.env.TRIAL_PARENT_NETWORK);

const profile = "/home/guest/profile";
export const relay = "/tmp/lustret-browse";
const id = readFileSync("/opt/lustret/extension.id", "utf8").trim();

const browseEnvironment = (state) => ({
  HOME: state,
  OPENCODE_BROWSER_HOME: state,
  OPENCODE_BROWSER_STORE_ID: id,
  OPENCODE_BROWSER_FILE_ROOTS: "/files",
  OPENCODE_BROWSER_AUTO_UPDATE: "off",
  OPENCODE_BROWSER_AUTOSTART: "0",
  OPENCODE_BROWSER_HUMAN_INPUT: "off",
  OPENCODE_BROWSER_ALLOW_FOREGROUND: "1",
});

const programs = {
  supervisor: ["/opt/lustret/supervisor", [], {}],
  browse: ["/opt/lustret/browse", ["mcp", "--tools", "execute"], browseEnvironment(relay)],
  files: ["/opt/lustret/files", [], {}],
};

// The disk is the profile directory only. The role check needs the real UID, so
// exec starts the programs directly. The environment is the one that the role
// would set. Empty file systems stand in for the mounts of the task's files.
const children = new Set();
export const image = `synthetic@sha256:${"0".repeat(64)}`;
// Every relay token so far. No copy may contain one.
const tokens = new Set();
// The directories of the copies, the oldest first.
export const copies = [];
let exited;
// The mounts of the task's files, each with the end of its process.
const mounts = new Map();
export const container = {
  running: false,
  start({ image: named, containerSnapshot }) {
    assert(!container.running && (named === image) !== Boolean(containerSnapshot));
    container.running = true;
    exited = Promise.withResolvers();
    rmSync(profile, { recursive: true, force: true });
    if (containerSnapshot)
      cpSync(containerSnapshot.id, profile, { recursive: true, verbatimSymlinks: true });
  },
  monitor: () => exited.promise,
  async snapshotContainer() {
    // The clean close ended every process and deleted the relay's state. Chrome's
    // empty zygote processes can take some more milliseconds.
    await until(() => others().length === 0, performance.now() + 500);
    assert(
      !mounts.size && !existsSync(relay) && ![...tokens].some((token) => contains(profile, token)),
    );
    const copy = `/work/copy-${copies.length + 1}`;
    cpSync(profile, copy, { recursive: true, verbatimSymlinks: true });
    copies.push(copy);
    return { id: copy };
  },
  async destroy() {
    for (const pid of others()) {
      try {
        process.kill(pid, "SIGKILL");
      } catch (error) {
        // It ended by itself after the listing.
        assert.equal(error.code, "ESRCH");
      }
    }
    await until(() => children.size === 0 && others().length === 0);
    rmSync(relay, { recursive: true, force: true });
    container.running = false;
    mounts.clear();
    exited.resolve();
  },
  async exec(argv, { signal }) {
    if (argv.includes("/usr/local/bin/tigrisfs")) {
      assert(!mounts.has(argv.at(-1)));
      const ended = Promise.withResolvers();
      mounts.set(argv.at(-1), ended);
      return { exitCode: ended.promise };
    }
    if (argv[0] === "/usr/bin/umount") {
      mounts.get(argv.at(-1)).resolve(0);
      mounts.delete(argv.at(-1));
      return { exitCode: Promise.resolve(0) };
    }
    // Nobody looks at the browser here.
    if (argv.includes("desk")) return { exitCode: Promise.resolve(1), stdin: new WritableStream() };
    const [role] = argv.slice(argv.indexOf("/opt/lustret/role") + 1);
    assert(argv.includes("/opt/lustret/role") && Object.hasOwn(programs, role));
    assert.equal(mounts.size, 2, "Every program needs the task's files");
    const [file, args, env] = programs[role];
    if (role === "browse") tokens.add(relayToken());
    const child = spawn(file, args, { env, stdio: ["pipe", "pipe", "ignore"] });
    children.add(child);
    signal.addEventListener("abort", () => child.kill("SIGKILL"), { once: true });
    const { promise, resolve } = Promise.withResolvers();
    child.once("close", (code) => {
      children.delete(child);
      resolve(code);
    });
    return {
      exitCode: promise,
      stdin: Writable.toWeb(child.stdin),
      stdout: Readable.toWeb(child.stdout),
    };
  },
};

export async function until(ready, end = performance.now() + 10_000) {
  if (ready()) return;
  assert(performance.now() < end, "Nothing changed for too long");
  await sleep(20);
  await until(ready, end);
}

// Every process of the sandbox except its first one and this driver.
export const others = () =>
  readdirSync("/proc")
    .filter((name) => /^\d+$/u.test(name))
    .map(Number)
    .filter((pid) => pid !== 1 && pid !== process.pid);

const relayToken = () => readFileSync(`${relay}/relay-token`, "utf8").trim();
// Whether the running relay serves a client that has this copy of its state.
export const accepts = (state) =>
  spawnSync("/opt/lustret/browse", ["tabs", "list"], { env: browseEnvironment(state) }).status ===
  0;
const contains = (directory, value) =>
  readdirSync(directory, { recursive: true, withFileTypes: true }).some(
    (entry) => entry.isFile() && readFileSync(`${entry.parentPath}/${entry.name}`).includes(value),
  );

export const quiet = () => children.size === 0;
