import assert from "node:assert/strict";
import { test } from "node:test";
import { sqlite } from "./test-storage.mjs";
import { temporaryTask } from "./temporary-task.mjs";

const ended = { failed: false, personNeeded: false };
const day = 86_400_000;
const scope = Object.freeze({ owner: "synthetic", task: "one", authorization: "current" });
const read = "a".repeat(64);
const submit = "b".repeat(64);
const denied = /Unavailable/u;

function setup(t) {
  const db = sqlite(t);
  let at = 100;
  const reopen = () => temporaryTask(db.open(), () => at);
  const task = reopen();
  const { next: id } = task.open(scope);
  return {
    task,
    id,
    db,
    reopen,
    time(value) {
      at = value;
    },
  };
}
function idle(task, id) {
  const start = task.admit(scope, id, read);
  const sent = task.dispatch(scope, id, start.profile.revision);
  const done = task.complete(scope, id, ended);
  const saving = task.beginIdleStop(scope, sent.profile.revision);
  task.saved(scope, saving, "private-handle");
  return done.next;
}

test("metadata creates no browser and only one admission can request a fresh launch", (t) => {
  const { id, db, task, reopen, time } = setup(t);
  assert.equal(task.status(scope).profile.phase, "new");
  assert.equal(db.read("SELECT * FROM unnamed_profile").length, 0);
  assert.throws(() => task.beginIdleStop(scope, 0), denied);
  const first = task.admit(scope, id, submit);
  assert.deepEqual(first.launch, { kind: "fresh" });
  assert.equal(first.profile.expiresAt, 100 + day);
  time(101);
  const replay = reopen().admit(scope, id, submit);
  assert(!replay.accepted && !("launch" in replay));
  assert.deepEqual(replay.profile, first.profile);
});

test("failure of either table rolls back the whole transition", (t) => {
  const db = sqlite(t);
  const storage = db.open();
  const task = temporaryTask(storage, () => 100);
  const { next: id } = task.open(scope);
  storage.sql.exec(
    "CREATE TRIGGER fail BEFORE INSERT ON unnamed_profile BEGIN SELECT RAISE(ABORT, 'fixture'); END",
  );
  assert.throws(() => task.admit(scope, id, read), /fixture/u);
  assert.equal(task.status(scope).next, id);
  assert.equal(task.status(scope).operation, null);
  storage.sql.exec("DROP TRIGGER fail");
  const next = idle(task, id);
  const restoration = task.admit(scope, next, submit);
  storage.sql.exec(
    "CREATE TRIGGER fail BEFORE UPDATE OF phase ON operations BEGIN SELECT RAISE(ABORT, 'fixture'); END",
  );
  assert.throws(() => task.dispatch(scope, next, restoration.profile.revision), /fixture/u);
  const current = task.status(scope);
  assert.equal(current.profile.phase, "restoring");
  assert.equal(current.operation.phase, "accepted");
  assert.equal(db.read("SELECT snapshot FROM unnamed_profile")[0].snapshot, null);
  storage.sql.exec("DROP TRIGGER fail");
  assert.equal(task.dispatch(scope, next, current.profile.revision).profile.phase, "active");
});

test("the saved pointer is consumed once, even with a known next ID before save", (t) => {
  const { task, id, reopen, time } = setup(t);
  const rev = task.admit(scope, id, read).profile.revision;
  assert.throws(() => task.beginIdleStop(scope, rev), denied);
  task.dispatch(scope, id, rev);
  assert.throws(() => task.beginIdleStop(scope, rev), denied);
  const { next } = task.complete(scope, id, ended);
  const saving = task.beginIdleStop(scope, rev);
  assert.equal(task.status(scope).next, null);
  assert.throws(() => task.admit(scope, next, submit), { reason: "saving" });
  assert.throws(() => task.saved(scope, rev, "late"), denied);
  task.saved(scope, saving, "private-handle");
  time(100 + day - 1);
  const restored = reopen();
  assert.equal(restored.status(scope).next, next);
  assert(!JSON.stringify(restored.status(scope)).includes("private-handle"));
  assert.equal(restored.admit(scope, id, read).profile.expiresAt, 100 + day);
  const start = restored.admit(scope, next, submit);
  assert.deepEqual(start.launch, { kind: "restore", snapshot: "private-handle" });
  for (let n = 0; n < 8; n++) assert(!("launch" in restored.admit(scope, next, submit)));
  assert.throws(() => restored.dispatch(scope, next, rev), denied);
  assert.throws(() => restored.dispatch(scope, id, start.profile.revision), denied);
  const dispatched = restored.dispatch(scope, next, start.profile.revision);
  assert.equal(dispatched.profile.phase, "active");
  assert.throws(() => restored.dispatch(scope, next, dispatched.profile.revision), denied);
  assert.throws(() => restored.saved(scope, saving, "late"), denied);
  assert.equal(restored.complete(scope, next, ended).profile.expiresAt, 99 + 2 * day);
});

test("a missing reply blocks further work until the guest is quiescent", (t) => {
  const { task, id, reopen } = setup(t);
  const rev = task.admit(scope, id, submit).profile.revision;
  task.dispatch(scope, id, rev);
  const fresh = reopen();
  const state = fresh.status(scope);
  assert.equal(state.next, null);
  assert.equal(state.operation.phase, "dispatched");
  assert.throws(() => fresh.beginIdleStop(scope, rev), denied);
  assert.throws(() => fresh.interrupted(scope, id, rev + 1), denied);
  assert.equal(fresh.status(scope).operation.phase, "dispatched");
  const other = crypto.randomUUID();
  assert.throws(() => fresh.interrupted(scope, other, rev), { reason: "no_operation" });
  const { next, firstUnknown } = fresh.interrupted(scope, id, rev);
  assert.equal(firstUnknown, id);
  assert.throws(() => fresh.admit(scope, next, submit), {
    message: "Unavailable operation",
    reason: "unknown_outcome",
    operation: id,
  });
  const later = fresh.admit(scope, next, submit, id);
  assert.equal(later.accepted, true);
  assert.throws(() => fresh.interrupted(scope, id, rev), { reason: "not_running" });
  assert.throws(() => fresh.complete(scope, id, ended), denied);
  fresh.dispatch(scope, next, later.profile.revision);
  assert.equal(fresh.complete(scope, next, ended).firstUnknown, id);
  assert.equal(fresh.reconcile(scope, id).firstUnknown, null);
});

test("a restored guest stays usable when its first operation is cancelled", (t) => {
  const { task, id, db } = setup(t);
  const next = idle(task, id);
  const { profile } = task.admit(scope, next, submit);
  assert.throws(() => task.interrupted(scope, next, profile.revision - 1), denied);
  const state = task.interrupted(scope, next, profile.revision);
  assert.deepEqual([state.operation.phase, state.profile.phase], ["cancelled", "active"]);
  assert.equal(state.profile.expiresAt, profile.expiresAt);
  assert.equal(db.read("SELECT snapshot FROM unnamed_profile")[0].snapshot, null);
  assert.equal(task.admit(scope, state.next, submit).launch, undefined);
});

test("a restart while restoring never returns or reactivates the old profile", (t) => {
  const { task, id, reopen } = setup(t);
  const next = idle(task, id);
  const restore = task.admit(scope, next, submit);
  const fresh = reopen();
  const rev = restore.profile.revision;
  assert.throws(() => fresh.restarted(scope), denied);
  const after = reopen();
  assert.throws(() => after.open(scope), denied);
  assert.throws(() => after.admit(scope, next, submit), denied);
  assert.throws(() => after.dispatch(scope, next, rev), denied);
});

for (const action of ["status", "replay", "next", "late save"])
  test(`expiry during ${action} closes both tables even if the clock rolls back`, (t) => {
    const { task, id, db, reopen, time } = setup(t);
    const next = idle(task, id);
    time(100 + day);
    assert.throws(
      () =>
        ({
          status: () => task.status(scope),
          replay: () => task.admit(scope, id, read),
          next: () => task.admit(scope, next, submit),
          "late save": () => task.saved(scope, 1, "late"),
        })[action](),
      denied,
    );
    time(101);
    const after = reopen();
    assert.equal(db.read("SELECT snapshot FROM unnamed_profile")[0].snapshot, null);
    assert.equal(db.read("SELECT next_id FROM operation_task")[0].next_id, null);
    assert.throws(() => after.status(scope), { reason: "no_task" });
    assert.throws(() => after.admit(scope, next, submit), { reason: "no_task" });
  });

test("close or revocation wins even before startup or during save", (t) => {
  for (const stage of ["new", "saving", "active"]) {
    const { task, id, reopen, time } = setup(t);
    let rev;
    if (stage !== "new") {
      rev = task.admit(scope, id, read).profile.revision;
      task.dispatch(scope, id, rev);
      if (stage === "saving") {
        task.complete(scope, id, ended);
        rev = task.beginIdleStop(scope, rev);
      }
    }
    const before = task.status(scope);
    const other = { ...scope, authorization: "older" };
    const wrong = { ...scope, task: "two" };
    for (const change of [other, wrong, { ...scope, owner: "other" }]) {
      assert.throws(() => task.status(change), { reason: "no_task" });
      assert.throws(() => task.admit(change, id, read), denied);
      assert.throws(() => task.end(change), denied);
      assert.deepEqual(task.status(scope), before);
    }
    time(Number.NaN);
    task.end(scope);
    time(100);
    const after = reopen();
    after.end(scope);
    assert.throws(() => after.saved(scope, rev, "late"), denied);
    assert.throws(() => after.complete(scope, id, ended), denied);
    assert.throws(() => after.open(scope), denied);
  }
});

test("a restarted controller keeps only a task without a running browser", (t) => {
  const { id, task, reopen } = setup(t);
  assert.equal(task.restarted(scope).phase, "new");
  const next = idle(task, id);
  const kept = reopen();
  assert.equal(kept.restarted(scope).phase, "idle");
  assert.equal(kept.admit(scope, next, read).launch.kind, "restore");
  // The restore was interrupted. Its snapshot is spent.
  assert.throws(() => reopen().restarted(scope), denied);
  assert.throws(() => reopen().status(scope), denied);
});

for (const phase of ["active", "saving"]) {
  test(`a restart ends a task that was ${phase}`, (t) => {
    const { id, task, reopen } = setup(t);
    const start = task.admit(scope, id, read);
    const { profile } = task.dispatch(scope, id, start.profile.revision);
    const { next } = task.complete(scope, id, ended);
    if (phase === "saving") task.beginIdleStop(scope, profile.revision);
    const restarted = reopen();
    assert.equal(restarted.status(scope).profile.phase, phase);
    assert.throws(() => restarted.restarted(scope), denied);
    assert.throws(() => restarted.admit(scope, next, submit), denied);
  });
}
