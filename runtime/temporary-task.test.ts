import assert from "node:assert/strict";
import { test } from "vitest";
import { sqlite } from "./test-storage.ts";
import { taskTables } from "./task-tables.ts";
import { temporaryTask } from "./temporary-task.ts";

const ended = { failed: false, personNeeded: false };
const day = 86_400_000;
const read = "a".repeat(64);
const submit = "b".repeat(64);
const denied = /Unavailable/u;

function setup(t) {
  const db = sqlite(t, taskTables);
  let at = 100;
  const reopen = () => temporaryTask(db.open(), () => at);
  const task = reopen();
  const { next: id } = task.open();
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
  const start = task.admit(id, read);
  const sent = task.dispatch(id, start.profile.revision);
  const done = task.complete(id, ended);
  const saving = task.beginIdleStop(sent.profile.revision);
  task.saved(saving, "private-handle");
  return done.next;
}

test("metadata creates no browser and only one admission can request a fresh launch", (t) => {
  const { id, db, task, reopen, time } = setup(t);
  assert.equal(task.status().profile.phase, "new");
  assert.equal(db.read("SELECT * FROM unnamed_profile").length, 0);
  assert.throws(() => task.beginIdleStop(0), denied);
  const first = task.admit(id, submit);
  assert.deepEqual(first.launch, { kind: "fresh" });
  assert.equal(first.profile.expiresAt, 100 + day);
  time(101);
  const replay = reopen().admit(id, submit);
  assert(!replay.accepted && !("launch" in replay));
  assert.deepEqual(replay.profile, first.profile);
});

test("failure of either table rolls back the whole transition", (t) => {
  const db = sqlite(t, taskTables);
  const storage = db.open();
  const task = temporaryTask(storage, () => 100);
  const { next: id } = task.open();
  storage.sql.exec(
    "CREATE TRIGGER fail BEFORE INSERT ON unnamed_profile BEGIN SELECT RAISE(ABORT, 'fixture'); END",
  );
  assert.throws(() => task.admit(id, read), /fixture/u);
  assert.equal(task.status().next, id);
  assert.equal(task.status().operation, null);
  storage.sql.exec("DROP TRIGGER fail");
  const next = idle(task, id);
  const restoration = task.admit(next, submit);
  storage.sql.exec(
    "CREATE TRIGGER fail BEFORE UPDATE OF phase ON operations BEGIN SELECT RAISE(ABORT, 'fixture'); END",
  );
  assert.throws(() => task.dispatch(next, restoration.profile.revision), /fixture/u);
  const current = task.status();
  assert.equal(current.profile.phase, "restoring");
  assert.equal(current.operation.phase, "accepted");
  assert.equal(db.read("SELECT snapshot FROM unnamed_profile")[0].snapshot, null);
  storage.sql.exec("DROP TRIGGER fail");
  assert.equal(task.dispatch(next, current.profile.revision).profile.phase, "active");
});

test("the saved pointer is consumed once, even with a known next ID before save", (t) => {
  const { task, id, reopen, time } = setup(t);
  const rev = task.admit(id, read).profile.revision;
  assert.throws(() => task.beginIdleStop(rev), denied);
  task.dispatch(id, rev);
  assert.throws(() => task.beginIdleStop(rev), denied);
  const { next } = task.complete(id, ended);
  const saving = task.beginIdleStop(rev);
  assert.equal(task.status().next, null);
  assert.throws(() => task.admit(next, submit), { reason: "saving" });
  assert.throws(() => task.saved(rev, "late"), denied);
  task.saved(saving, "private-handle");
  time(100 + day - 1);
  const restored = reopen();
  assert.equal(restored.status().next, next);
  assert(!JSON.stringify(restored.status()).includes("private-handle"));
  assert.equal(restored.admit(id, read).profile.expiresAt, 100 + day);
  const start = restored.admit(next, submit);
  assert.deepEqual(start.launch, { kind: "restore", snapshot: "private-handle" });
  for (let n = 0; n < 8; n++) assert(!("launch" in restored.admit(next, submit)));
  assert.throws(() => restored.dispatch(next, rev), denied);
  assert.throws(() => restored.dispatch(id, start.profile.revision), denied);
  const dispatched = restored.dispatch(next, start.profile.revision);
  assert.equal(dispatched.profile.phase, "active");
  assert.throws(() => restored.dispatch(next, dispatched.profile.revision), denied);
  assert.throws(() => restored.saved(saving, "late"), denied);
  assert.equal(restored.complete(next, ended).profile.expiresAt, 99 + 2 * day);
});

test("a missing reply blocks further work until the guest is quiescent", (t) => {
  const { task, id, reopen } = setup(t);
  const rev = task.admit(id, submit).profile.revision;
  task.dispatch(id, rev);
  const fresh = reopen();
  const state = fresh.status();
  assert.equal(state.next, null);
  assert.equal(state.operation.phase, "dispatched");
  assert.throws(() => fresh.beginIdleStop(rev), denied);
  assert.throws(() => fresh.interrupted(id, rev + 1), denied);
  assert.equal(fresh.status().operation.phase, "dispatched");
  const other = crypto.randomUUID();
  assert.throws(() => fresh.interrupted(other, rev), { reason: "no_operation" });
  const { next, firstUnknown } = fresh.interrupted(id, rev);
  assert.equal(firstUnknown, id);
  assert.throws(() => fresh.admit(next, submit), {
    message: "Unavailable operation",
    reason: "unknown_outcome",
    operation: id,
  });
  const later = fresh.admit(next, submit, id);
  assert.equal(later.accepted, true);
  assert.throws(() => fresh.interrupted(id, rev), { reason: "not_running" });
  assert.throws(() => fresh.complete(id, ended), denied);
  fresh.dispatch(next, later.profile.revision);
  assert.equal(fresh.complete(next, ended).firstUnknown, id);
});

test("a restored guest stays usable when its first operation is cancelled", (t) => {
  const { task, id, db } = setup(t);
  const next = idle(task, id);
  const { profile } = task.admit(next, submit);
  assert.throws(() => task.interrupted(next, profile.revision - 1), denied);
  const state = task.interrupted(next, profile.revision);
  assert.deepEqual([state.operation.phase, state.profile.phase], ["cancelled", "active"]);
  assert.equal(state.profile.expiresAt, profile.expiresAt);
  assert.equal(db.read("SELECT snapshot FROM unnamed_profile")[0].snapshot, null);
  assert.equal(task.admit(state.next, submit).launch, undefined);
});

test("a restart while restoring never returns or reactivates the old profile", (t) => {
  const { task, id, reopen } = setup(t);
  const next = idle(task, id);
  const restore = task.admit(next, submit);
  const fresh = reopen();
  const rev = restore.profile.revision;
  assert.throws(() => fresh.restarted(), denied);
  const after = reopen();
  assert.throws(() => after.open(), denied);
  assert.throws(() => after.admit(next, submit), denied);
  assert.throws(() => after.dispatch(next, rev), denied);
});

for (const action of ["status", "replay", "next", "late save"])
  test(`expiry during ${action} closes both tables even if the clock rolls back`, (t) => {
    const { task, id, db, reopen, time } = setup(t);
    const next = idle(task, id);
    time(100 + day);
    assert.throws(
      () =>
        ({
          status: () => task.status(),
          replay: () => task.admit(id, read),
          next: () => task.admit(next, submit),
          "late save": () => task.saved(1, "late"),
        })[action](),
      denied,
    );
    time(101);
    const after = reopen();
    assert.equal(db.read("SELECT snapshot FROM unnamed_profile")[0].snapshot, null);
    assert.equal(db.read("SELECT next_id FROM operation_task")[0].next_id, null);
    assert.throws(() => after.status(), { reason: "no_task" });
    assert.throws(() => after.admit(next, submit), { reason: "no_task" });
  });

test("close or revocation wins even before startup or during save", (t) => {
  for (const stage of ["new", "saving", "active"]) {
    const { task, id, reopen, time } = setup(t);
    let rev;
    if (stage !== "new") {
      rev = task.admit(id, read).profile.revision;
      task.dispatch(id, rev);
      if (stage === "saving") {
        task.complete(id, ended);
        rev = task.beginIdleStop(rev);
      }
    }
    time(Number.NaN);
    task.end();
    time(100);
    const after = reopen();
    after.end();
    assert.throws(() => after.saved(rev, "late"), denied);
    assert.throws(() => after.complete(id, ended), denied);
    assert.throws(() => after.open(), denied);
  }
});

test("a restarted controller keeps only a task without a running browser", (t) => {
  const { id, task, reopen } = setup(t);
  assert.equal(task.restarted().phase, "new");
  const next = idle(task, id);
  const kept = reopen();
  assert.equal(kept.restarted().phase, "idle");
  assert.equal(kept.admit(next, read).launch.kind, "restore");
  // The restore was interrupted. Its snapshot is spent.
  assert.throws(() => reopen().restarted(), denied);
  assert.throws(() => reopen().status(), denied);
});

for (const phase of ["active", "saving"]) {
  test(`a restart ends a task that was ${phase}`, (t) => {
    const { id, task, reopen } = setup(t);
    const start = task.admit(id, read);
    const { profile } = task.dispatch(id, start.profile.revision);
    const { next } = task.complete(id, ended);
    if (phase === "saving") task.beginIdleStop(profile.revision);
    const restarted = reopen();
    assert.equal(restarted.status().profile.phase, phase);
    assert.throws(() => restarted.restarted(), denied);
    assert.throws(() => restarted.admit(next, submit), denied);
  });
}
