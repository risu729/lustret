import assert from "node:assert/strict";
import { test } from "vitest";
import { unnamedProfile } from "./unnamed.ts";

import { sqlite } from "./test-storage.ts";
import { taskTables } from "./task-tables.ts";

const day = 86_400_000;
const denied = /Unavailable/u;

function fixture(t) {
  const db = sqlite(t, taskTables);
  let at = 100;
  return {
    open: () => unnamedProfile(db.open(), () => at),
    time: (value) => {
      at = value;
    },
    pointer: () => db.read("SELECT snapshot FROM unnamed_profile")[0].snapshot,
  };
}

function idle(profile) {
  const revision = profile.start();
  const saving = profile.beginIdleStop(revision);
  return profile.saved(saving, "copy");
}

test("a saved copy can be resumed after a restart", (t) => {
  const f = fixture(t);
  const revision = idle(f.open());
  const profile = f.open();
  assert.deepEqual(profile.status(), { phase: "idle", revision, expiresAt: day + 100 });
  assert.equal(profile.resume(revision).snapshot, "copy");
});

test("only an admitted operation can keep a task alive, including a resume just before expiry", (t) => {
  const f = fixture(t);
  const profile = f.open();
  const first = profile.start();
  f.time(200);
  const latest = profile.use(first);
  f.time(300);
  const saving = profile.beginIdleStop(latest);
  f.time(400);
  const revision = profile.saved(saving, "one");
  f.time(day + 199);
  assert.equal(profile.status().expiresAt, day + 200);
  const restoring = profile.resume(revision);
  assert.equal(restoring.snapshot, "one");
  f.time(day + 350);
  const active = profile.restored(restoring.revision);
  assert.deepEqual(profile.status(), {
    phase: "active",
    revision: active,
    expiresAt: 2 * day + 199,
  });
  const next = profile.beginIdleStop(active);
  const saved = profile.saved(next, "two");
  assert.equal(profile.resume(saved).snapshot, "two");
});

test("expiry at exactly 24 hours survives an exception, restart and clock rollback", (t) => {
  const f = fixture(t);
  const profile = f.open();
  const revision = idle(profile);
  f.time(day + 100);
  assert.throws(() => profile.resume(revision), denied);
  assert.equal(f.pointer(), null);
  f.time(101);
  const reopened = f.open();
  assert.throws(() => reopened.status(), denied);
  assert.throws(() => reopened.resume(revision), denied);
  reopened.end();
  assert.throws(() => reopened.start(), denied);
});

test("a delayed save or timer cannot renew an expired task", (t) => {
  const f = fixture(t);
  const profile = f.open();
  const saving = profile.beginIdleStop(profile.start());
  f.time(day + 100);
  assert.throws(() => profile.saved(saving, "late"), denied);
  assert.equal(f.pointer(), null);
  f.time(102);
  assert.throws(() => profile.saved(saving, "late"), denied);
});

test("concurrent callbacks are stale even within one millisecond", (t) => {
  const f = fixture(t);
  const profile = f.open();
  const first = profile.start();
  const latest = profile.use(first);
  assert.throws(() => profile.beginIdleStop(first), denied);
  assert.throws(() => profile.saved(latest, "no-idle-stop"), denied);
  const saving = profile.beginIdleStop(latest);
  assert.throws(() => profile.use(saving), denied);
  assert.throws(() => profile.resume(saving), denied);
  const saved = profile.saved(saving, "first");
  assert.throws(() => profile.saved(saving, "second"), denied);
  const restoring = profile.resume(saved);
  assert.equal(restoring.snapshot, "first");
  assert.equal(f.pointer(), null);
  const restarted = f.open();
  assert.throws(() => restarted.resume(saved), denied);
  assert.throws(() => restarted.use(restoring.revision), denied);
  assert.throws(() => restarted.beginIdleStop(restoring.revision), denied);
  const active = restarted.restored(restoring.revision);
  assert.throws(() => restarted.restored(restoring.revision), denied);
  const next = restarted.beginIdleStop(active);
  assert.throws(() => restarted.saved(saving, "old"), denied);
  restarted.saved(next, "new");
  assert.equal(f.pointer(), "new");
});

test("closing before the first command rejects a delayed start, even after restart", (t) => {
  const f = fixture(t);
  const profile = f.open();
  f.time(Number.NaN);
  profile.end();
  f.time(100);
  const reopened = f.open();
  assert.throws(() => reopened.start(), denied);
  assert.throws(() => reopened.status(), denied);
  reopened.end();
  assert.equal(f.pointer(), null);
});

for (const phase of ["active", "saving", "idle", "restoring"]) {
  test("closing or revoking a task while " + phase + " wins over a late callback", (t) => {
    const f = fixture(t);
    const profile = f.open();
    let rev = profile.start();
    if (phase !== "active") rev = profile.beginIdleStop(rev);
    if (phase === "idle" || phase === "restoring") rev = profile.saved(rev, "copy");
    if (phase === "restoring") rev = profile.resume(rev).revision;
    assert.equal(profile.status().phase, phase);
    profile.end();
    const reopened = f.open();
    reopened.end();
    assert.equal(f.pointer(), null);
    for (const action of [
      () => reopened.use(rev),
      () => reopened.beginIdleStop(rev),
      () => reopened.saved(rev, "late"),
      () => reopened.resume(rev),
      () => reopened.restored(rev),
      () => reopened.start(),
    ])
      assert.throws(action, denied);
  });
}

test("a failed clock does not move the task forward or block revocation", (t) => {
  const f = fixture(t);
  const profile = f.open();
  const rev = profile.start();
  for (const at of [99, -1, 0.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER]) {
    f.time(at);
    assert.throws(() => profile.use(rev), denied);
  }
  f.time(100);
  const saving = profile.beginIdleStop(rev);
  assert.throws(() => profile.saved(saving, ""), denied);
  assert.throws(() => profile.saved(saving, {} as string), denied);
  assert.equal(profile.status().revision, saving);
  f.time(Number.NaN);
  profile.end();
  assert.equal(f.pointer(), null);
});
