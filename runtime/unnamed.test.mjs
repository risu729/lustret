import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { unnamedProfile } from "./unnamed.mjs";

const day = 86_400_000;
const scope = Object.freeze({ owner: "alice", task: "one", authorization: "first" });
const denied = /Unavailable temporary profile/u;

// Run the production statements on disk. Model transactionSync with the same
// commit-on-return and rollback-on-throw behavior, including on expiry.
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "unnamed-"));
  const file = join(root, "task.sqlite");
  let db;
  let at = 100;
  t.after(() => {
    db?.close();
    rmSync(root, { recursive: true, force: true });
  });

  function open() {
    db?.close();
    db = new DatabaseSync(file);
    const storage = {
      sql: {
        exec(query, ...values) {
          const rows = db.prepare(query).all(...values);
          return { toArray: () => rows };
        },
      },
      transactionSync(run) {
        db.exec("BEGIN");
        try {
          const result = run();
          db.exec("COMMIT");
          return result;
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      },
    };
    return unnamedProfile(storage, () => at);
  }

  return {
    open,
    time: (value) => {
      at = value;
    },
    pointer: () => db.prepare("SELECT snapshot FROM unnamed_profile").get().snapshot,
  };
}

function idle(profile) {
  const revision = profile.start(scope);
  const saving = profile.beginIdleStop(scope, revision);
  return profile.saved(scope, saving, "copy");
}

test("resume survives a restart only for the same owner, task and authorization", (t) => {
  const f = fixture(t);
  const revision = idle(f.open());
  const profile = f.open();
  for (const change of [{ owner: "bob" }, { task: "two" }, { authorization: "second" }]) {
    const other = { ...scope, ...change };
    for (const action of [
      () => profile.start(other),
      () => profile.status(other),
      () => profile.resume(other, revision),
      () => profile.end(other),
    ])
      assert.throws(action, denied);
  }
  assert.deepEqual(profile.status(scope), { phase: "idle", revision, expiresAt: day + 100 });
  assert.equal(profile.resume(scope, revision).snapshot, "copy");
});

test("only an admitted operation can keep a task alive, including a resume just before expiry", (t) => {
  const f = fixture(t);
  const profile = f.open();
  const first = profile.start(scope);
  f.time(200);
  const latest = profile.use(scope, first);
  f.time(300);
  const saving = profile.beginIdleStop(scope, latest);
  f.time(400);
  const revision = profile.saved(scope, saving, "one");
  f.time(day + 199);
  assert.equal(profile.status(scope).expiresAt, day + 200);
  const restoring = profile.resume(scope, revision);
  assert.equal(restoring.snapshot, "one");
  f.time(day + 350);
  const active = profile.restored(scope, restoring.revision);
  assert.deepEqual(profile.status(scope), {
    phase: "active",
    revision: active,
    expiresAt: 2 * day + 199,
  });
  const next = profile.beginIdleStop(scope, active);
  const saved = profile.saved(scope, next, "two");
  assert.equal(profile.resume(scope, saved).snapshot, "two");
});

test("expiry at exactly 24 hours survives an exception, restart and clock rollback", (t) => {
  const f = fixture(t);
  const profile = f.open();
  const revision = idle(profile);
  f.time(day + 100);
  assert.throws(() => profile.resume(scope, revision), denied);
  assert.equal(f.pointer(), null);
  f.time(101);
  const reopened = f.open();
  assert.throws(() => reopened.status(scope), denied);
  assert.throws(() => reopened.resume(scope, revision), denied);
  reopened.end(scope);
  assert.throws(() => reopened.start(scope), denied);
});

test("a delayed save or timer cannot renew an expired task", (t) => {
  const f = fixture(t);
  const profile = f.open();
  const saving = profile.beginIdleStop(scope, profile.start(scope));
  f.time(day + 100);
  assert.throws(() => profile.saved(scope, saving, "late"), denied);
  assert.equal(f.pointer(), null);
  f.time(102);
  assert.throws(() => profile.saved(scope, saving, "late"), denied);
});

test("concurrent callbacks are stale even within one millisecond", (t) => {
  const f = fixture(t);
  const profile = f.open();
  const first = profile.start(scope);
  const latest = profile.use(scope, first);
  assert.throws(() => profile.beginIdleStop(scope, first), denied);
  assert.throws(() => profile.saved(scope, latest, "no-idle-stop"), denied);
  const saving = profile.beginIdleStop(scope, latest);
  assert.throws(() => profile.use(scope, saving), denied);
  assert.throws(() => profile.resume(scope, saving), denied);
  const saved = profile.saved(scope, saving, "first");
  assert.throws(() => profile.saved(scope, saving, "second"), denied);
  const restoring = profile.resume(scope, saved);
  assert.equal(restoring.snapshot, "first");
  assert.equal(f.pointer(), null);
  const restarted = f.open();
  assert.throws(() => restarted.resume(scope, saved), denied);
  assert.throws(() => restarted.use(scope, restoring.revision), denied);
  assert.throws(() => restarted.beginIdleStop(scope, restoring.revision), denied);
  const active = restarted.restored(scope, restoring.revision);
  assert.throws(() => restarted.restored(scope, restoring.revision), denied);
  const next = restarted.beginIdleStop(scope, active);
  assert.throws(() => restarted.saved(scope, saving, "old"), denied);
  restarted.saved(scope, next, "new");
  assert.equal(f.pointer(), "new");
});

test("closing before the first command rejects a delayed start, even after restart", (t) => {
  const f = fixture(t);
  const profile = f.open();
  f.time(Number.NaN);
  assert.throws(() => profile.end({ ...scope, owner: "" }), denied);
  profile.end(scope);
  f.time(100);
  const reopened = f.open();
  assert.throws(() => reopened.start(scope), denied);
  assert.throws(() => reopened.status(scope), denied);
  assert.throws(() => reopened.end({ ...scope, task: "two" }), denied);
  reopened.end(scope);
  assert.equal(f.pointer(), null);
});

for (const phase of ["active", "saving", "idle", "restoring"]) {
  test("closing or revoking a task while " + phase + " wins over a late callback", (t) => {
    const f = fixture(t);
    const profile = f.open();
    let rev = profile.start(scope);
    if (phase !== "active") rev = profile.beginIdleStop(scope, rev);
    if (phase === "idle" || phase === "restoring") rev = profile.saved(scope, rev, "copy");
    if (phase === "restoring") rev = profile.resume(scope, rev).revision;
    assert.equal(profile.status(scope).phase, phase);
    profile.end(scope);
    const reopened = f.open();
    reopened.end(scope);
    assert.equal(f.pointer(), null);
    for (const action of [
      () => reopened.use(scope, rev),
      () => reopened.beginIdleStop(scope, rev),
      () => reopened.saved(scope, rev, "late"),
      () => reopened.resume(scope, rev),
      () => reopened.restored(scope, rev),
      () => reopened.start(scope),
    ])
      assert.throws(action, denied);
  });
}

test("invalid input and a failed clock do not move the task forward or block revocation", (t) => {
  const f = fixture(t);
  const profile = f.open();
  for (const invalid of ["", "s".repeat(257), 2, undefined]) {
    assert.throws(() => profile.start({ ...scope, task: invalid }), denied);
  }
  const rev = profile.start(scope);
  for (const at of [99, -1, 0.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER]) {
    f.time(at);
    assert.throws(() => profile.use(scope, rev), denied);
  }
  f.time(100);
  const saving = profile.beginIdleStop(scope, rev);
  assert.throws(() => profile.saved(scope, saving, ""), denied);
  assert.throws(() => profile.saved(scope, saving, {}), denied);
  assert.equal(profile.status(scope).revision, saving);
  f.time(Number.NaN);
  profile.end(scope);
  assert.equal(f.pointer(), null);
});
