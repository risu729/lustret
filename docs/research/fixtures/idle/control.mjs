// A private test driver. Only runs inside the outer, throwaway bubblewrap.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  statfsSync,
  writeFileSync,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { temporaryTask } from "./temporary-task.mjs";
import { nodeStorage } from "./test-storage.mjs";

const outcome = { failed: false, personNeeded: false };

assert(process.getuid() !== 0 && process.cwd() === "/work");
assert(process.env.TRIAL_PARENT_NETWORK);
assert(process.env.TRIAL_PARENT_PIDS);
assert.notEqual(readlinkSync("/proc/self/ns/pid"), process.env.TRIAL_PARENT_PIDS);
assert.equal(import.meta.url, "file:///trial/control.mjs");
assert.notEqual(readlinkSync("/proc/self/ns/net"), process.env.TRIAL_PARENT_NETWORK);
assert.equal(statfsSync("/work").type, 0x01021994); // tmpfs
assert.equal(readFileSync("/proc/net/route", "utf8").trim().split("\n").length, 1);
const live = "/work/live";
const profile = live + "/profile";
const copies = "/work/copies";
mkdirSync(copies, { mode: 0o700 });
const day = 86_400_000;
const digest = createHash("sha256").update("observe the synthetic run lock").digest("hex");
const denied = /Unavailable/u;
const owner = "fixture";
let stage = "begin";
const metrics = { launches: 0, clean: 0, eof: 0, signals: 0, staged: 0, published: 0, restored: 0 };
let active;
function passing(name) {
  console.log("PASS " + name);
}
function prefs(root, mark) {
  const json = JSON.parse(readFileSync(root + "/Default/Preferences", "utf8"));
  assert.equal(json.profile.exit_type, "Normal");
  assert.equal(json.browser?.show_home_button === true, mark);
  assert(
    !readdirSync(root).some(
      (name) => name.startsWith("Singleton") || name === "DevToolsActivePort",
    ),
  );
}
function copy(a, b, mark) {
  assert(!existsSync(b));
  prefs(a, mark);
  cpSync(a, b, { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true });
  assert.notEqual(statSync(a).ino, statSync(b).ino);
  prefs(b, mark);
}
class Task {
  constructor(name) {
    this.scope = Object.freeze({ owner, task: name, authorization: "generation-1" });
    this.time = 100_000;
    this.reopen();
    this.next = this.api.open(this.scope).next;
    assert.equal(this.status().profile.phase, "new");
    assert.equal(this.db.prepare("SELECT count(*) AS n FROM unnamed_profile").get().n, 0);
  }
  reopen() {
    this.db?.close();
    this.db = new DatabaseSync("/work/" + this.scope.task + ".sqlite");
    this.api = temporaryTask(nodeStorage(this.db), () => this.time);
  }
  status() {
    return this.api.status(this.scope);
  }
  checkClosed(phase) {
    this.reopen();
    assert.throws(() => this.status(), denied);
    assert.throws(() => this.api.admit(this.scope, this.next, digest), denied);
    assert.throws(() => this.api.open(this.scope), denied);
    const row = this.db.prepare("SELECT phase, snapshot FROM unnamed_profile").get();
    assert.equal(row.phase, "closed");
    assert.equal(row.snapshot, null);
    assert.equal(this.db.prepare("SELECT next_id FROM operation_task").get().next_id, null);
    assert.equal(
      this.db.prepare("SELECT phase FROM operations ORDER BY seq DESC LIMIT 1").get().phase,
      phase,
    );
    this.db.close();
  }
}
function replay(t, id) {
  const r = t.api.admit(t.scope, id, digest);
  assert(!r.accepted && !("launch" in r) && !("snapshot" in r.profile));
  assert.equal(r.profile.expiresAt, t.deadline);
}
// The only candidate must be this trial's own freshly compiled supervisor
// inside the nested namespace. No host PID is visible to this driver.
function interruptSupervisor() {
  const exe = statSync("/work/supervisor");
  const pids = readdirSync("/proc")
    .filter((name) => /^\d+$/.test(name))
    .filter((pid) => {
      const file = statSync("/proc/" + pid + "/exe", { throwIfNoEntry: false });
      return file?.dev === exe.dev && file.ino === exe.ino;
    });
  assert.equal(pids.length, 1);
  process.kill(Number(pids[0]), "SIGTERM");
}
async function startGuest() {
  assert(!active);
  const p = spawn("/bin/bash", ["/trial/guest.sh", "browser"], { stdio: "pipe" });
  active = p;
  metrics.launches++;
  const first = Promise.withResolvers();
  const done = once(p, "close");
  const timer = setTimeout(() => p.kill("SIGKILL"), 42_000);
  const frames = [];
  let unexpected = false;
  // A pipe read can split a line. Keep the full transcript for the exit check.
  p.stdout.on("data", (bytes) => {
    frames.push(bytes);
    if (bytes.includes(10)) first.resolve();
  });
  p.stderr.on("data", () => {
    unexpected = true;
  });
  p.stdin.on("error", () => {
    unexpected = true;
  });
  p.once("close", () => clearTimeout(timer));
  await Promise.race([first.promise, done]);
  assert.equal(Buffer.concat(frames).toString(), "started\n");
  assert(!unexpected);
  return async (how) => {
    const id = randomUUID();
    if (how === "signal") interruptSupervisor();
    else p.stdin.end(how === "eof" ? "" : `close ${id}\n`);
    const [code, signal] = await done; // Wait for the whole guest wrapper.
    active = null;
    assert.equal(signal, null);
    assert(!unexpected);
    const clean = how === "close";
    assert.equal(code, clean ? 0 : 1);
    assert.equal(Buffer.concat(frames).toString(), clean ? `started\nclosed ${id}\n` : "started\n");
    if (clean) metrics.clean++;
    else if (how === "eof") metrics.eof++;
    else metrics.signals++;
  };
}
async function begin(t, mark, expected, cut = "") {
  const { api, scope, next: id } = t;
  t.last = id;
  const entry = api.admit(scope, id, digest);
  assert(entry.accepted && entry.launch.kind === expected);
  t.deadline = t.time + day;
  assert.equal(entry.profile.expiresAt, t.deadline);
  assert.equal(t.status().next, null);
  assert.throws(() => api.beginIdleStop(scope, entry.profile.revision), denied);
  replay(t, id);
  mkdirSync(live, { mode: 0o700 });
  if (expected === "restore") {
    assert.equal(entry.profile.phase, "restoring");
    assert.equal(t.db.prepare("SELECT snapshot FROM unnamed_profile").get().snapshot, null);
    assert.equal(entry.launch.snapshot, t.saved);
    copy(copies + "/" + t.saved, profile, mark);
    metrics.restored++;
  } else if (mark) {
    // A benign offline preference, seeded only on the first launch.
    mkdirSync(profile + "/Default", { recursive: true, mode: 0o700 });
    writeFileSync(profile + "/Default/Preferences", '{"browser":{"show_home_button":true}}', {
      mode: 0o600,
    });
  }
  const stop = await startGuest();
  if (cut === "restore") {
    await stop("signal");
    api.end(scope); // The guest is gone. Do not claim it can be reused.
    assert.throws(() => api.dispatch(scope, id, entry.profile.revision), denied);
    rmSync(live, { recursive: true });
    t.checkClosed("cancelled");
    return;
  }
  const sent = api.dispatch(scope, id, entry.profile.revision);
  assert.equal(sent.profile.phase, "active");
  // Fixed local observation only. The supervisor has no arbitrary command path.
  assert(lstatSync(profile + "/SingletonLock").isSymbolicLink());
  assert(!existsSync(profile + "/DevToolsActivePort"));
  t.rev = sent.profile.revision;
  assert.throws(() => api.beginIdleStop(scope, t.rev), denied);
  if (cut === "dispatch") {
    await stop("signal");
    assert.equal(t.status().next, null);
    api.end(scope);
    assert.throws(() => api.complete(scope, id, outcome), denied);
    rmSync(live, { recursive: true });
    t.checkClosed("unknown");
    return;
  }
  t.time += 1_000;
  t.next = api.complete(scope, id, outcome).next;
  assert(t.next);
  return stop;
}
async function idle(t, mark, expected, mode = "save") {
  const stop = await begin(t, mark, expected);
  const { api, scope } = t;
  t.time += 3_000; // Simulated idle event, not a proposed inactivity threshold.
  const saving = api.beginIdleStop(scope, t.rev);
  assert.equal(t.status().next, null);
  assert.throws(() => api.admit(scope, t.next, digest), denied);
  assert.throws(() => api.saved(scope, t.rev, "stale"), denied);
  replay(t, t.last);
  await stop(mode === "eof" ? "eof" : "close");
  prefs(profile, mark);
  if (mode === "eof") {
    api.end(scope);
    rmSync(live, { recursive: true });
    assert.throws(() => api.saved(scope, saving, "late"), denied);
    t.checkClosed("completed");
    return;
  }
  const handle = randomUUID();
  copy(profile, copies + "/" + handle, mark);
  metrics.staged++;
  rmSync(live, { recursive: true });
  if (mode === "revoked" || mode === "too-late") {
    if (mode === "revoked") api.end(scope);
    else t.time = t.deadline;
    assert.throws(() => api.saved(scope, saving, handle), denied);
    assert(existsSync(copies + "/" + handle));
    t.checkClosed("completed");
    return;
  }
  api.saved(scope, saving, handle);
  metrics.published++;
  t.saved = handle;
  t.reopen();
  assert.equal(t.status().profile.phase, "idle");
  assert.equal(t.status().profile.expiresAt, t.deadline);
  assert.equal(t.status().next, t.next);
  assert(!JSON.stringify(t.status()).includes(handle));
}
async function execute() {
  stage = "first idle";
  const a = new Task("first");
  assert(!active && !existsSync(live));
  await idle(a, true, "fresh");
  passing("clean stop, marked profile copied, original removed, SQLite reopened");
  stage = "isolated task";
  const b = new Task("second");
  for (const wrong of [
    b.scope,
    { ...a.scope, owner: "different" },
    { ...a.scope, authorization: "different" },
  ]) {
    assert.throws(() => a.api.status(wrong), denied);
    assert.throws(() => a.api.admit(wrong, a.next, digest), denied);
    assert.throws(() => a.api.end(wrong), denied);
  }
  const stop = await begin(b, false, "fresh");
  b.api.end(b.scope);
  await stop("close");
  prefs(profile, false);
  rmSync(live, { recursive: true });
  b.checkClosed("completed");
  assert.equal(metrics.staged, 1);
  passing("wrong scope denied, different task fresh, explicit end survives clean shutdown");
  stage = "resume just before expiry";
  a.time = a.deadline - 1;
  replay(a, a.last);
  const old = a.saved;
  await idle(a, true, "restore");
  assert.notEqual(old, a.saved);
  passing("same task restored at 24h minus 1ms, marker persisted, new idle save");
  stage = "exact expiry";
  a.time = a.deadline;
  assert.throws(() => a.api.admit(a.scope, a.next, digest), denied);
  a.time -= 1;
  a.checkClosed("completed");
  assert(existsSync(copies + "/" + a.saved) && !existsSync(live));
  passing("exactly 24h after latest admission denied, clock rollback and restart cannot reopen");
  stage = "controller EOF";
  await idle(new Task("lost"), false, "fresh", "eof");
  passing("EOF during idle close refused save despite Normal exit preference");
  stage = "interrupted restore";
  const interrupted = new Task("restore");
  await idle(interrupted, true, "fresh");
  await begin(interrupted, true, "restore", "restore");
  assert(existsSync(copies + "/" + interrupted.saved));
  passing("SIGTERM before dispatch cancelled accepted restore, consumed copy unavailable");
  stage = "interrupted dispatch";
  await begin(new Task("dispatch"), false, "fresh", "dispatch");
  passing("SIGTERM during dispatched operation retained unknown outcome and closed task");
  async function rejectSave(mode) {
    stage = mode;
    await idle(new Task(mode), false, "fresh", mode);
    passing(mode + " save refused publication despite clean shutdown and staged copy");
  }
  await rejectSave("revoked");
  await rejectSave("too-late");
  assert.deepEqual(metrics, {
    launches: 9,
    clean: 6,
    eof: 1,
    signals: 2,
    staged: 5,
    published: 3,
    restored: 2,
  });
  console.log(JSON.stringify(metrics));
}
try {
  await execute();
} catch (error) {
  if (active) active.kill("SIGKILL");
  const line = error.stack?.match(/control\.mjs:(\d+)/u)?.[1];
  console.error("FAIL", stage, error.code ?? error.name, "fixture line", line);
  process.exitCode = 1;
}
