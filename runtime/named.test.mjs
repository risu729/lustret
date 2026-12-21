import assert from "node:assert/strict";
import { test } from "node:test";
import { namedProfile, profileKey } from "./named.mjs";
import { sqlite } from "./test-storage.mjs";

const scope = Object.freeze({
  owner: "one",
  profile: "shared",
  task: "first",
  authorization: "original",
  route: "east",
  image: "base",
});
const other = { ...scope, task: "second", authorization: "renewed", route: "west" };
const version = "base/profile-1";
const denied = /Unavailable named profile/u;
const steps = {
  starting: (lease, rev) => lease.ready(scope, rev),
  active: (lease, rev) => lease.drain(scope, rev),
  draining: (lease, rev) => lease.beginSave(scope, rev),
  saving: (lease, rev) => lease.saved(scope, rev, "copy"),
  stopping: (lease, rev) => lease.stopped(scope, rev),
};

function prepare(lease, target = "idle") {
  let state = lease.acquire(scope, 0, version);
  for (const [phase, step] of Object.entries(steps)) {
    if (phase === target) break;
    state = step(lease, state.revision);
  }
  assert.equal(state.phase, target);
  return state;
}

test("only the owner and canonical profile select the lease", (t) => {
  const key = profileKey(scope);
  for (const change of [other, { image: "new" }, { caller: "job" }])
    assert.equal(profileKey({ ...scope, ...change }), key);
  assert.notEqual(
    profileKey({ owner: "a:b", profile: "c" }),
    profileKey({ owner: "a", profile: "b:c" }),
  );
  const lease = namedProfile(sqlite(t).open());
  const idle = prepare(lease);
  for (const change of [{ owner: "two" }, { profile: "another" }]) {
    const wrong = { ...scope, ...change };
    assert.notEqual(profileKey(wrong), key);
    assert.throws(() => lease.inspect(wrong), denied);
    assert.throws(() => lease.acquire(wrong, idle.revision, version), denied);
    assert.throws(() => lease.invalidate(wrong, idle.revision), denied);
  }
  assert.deepEqual(lease.inspect(other), idle);
});

test("one run stays exclusive through every phase and restart until confirmed stop", (t) => {
  const db = sqlite(t);
  let lease = namedProfile(db.open());
  assert.deepEqual(lease.inspect(scope), { phase: "idle", revision: 0, run: null });
  const start = lease.acquire(scope, 0, version);
  assert.deepEqual(start, { phase: "starting", run: 1, revision: 1, launch: { kind: "fresh" } });
  let revision = start.revision;
  for (const [phase, step] of Object.entries(steps)) {
    lease = namedProfile(db.open());
    assert.deepEqual(lease.inspect(scope), { phase, revision, run: start.run });
    for (const change of [{ task: "second" }, { authorization: "renewed" }]) {
      const rival = { ...scope, ...change };
      assert.throws(() => lease.inspect(rival), denied);
      assert.throws(() => lease.acquire(rival, revision, version), denied);
      assert.throws(() => lease.invalidate(rival, revision), denied);
    }
    assert.throws(() => lease.acquire(scope, revision, version), denied);
    assert.throws(() => lease.acquire({ ...scope, route: "west" }, revision, version), denied);
    assert.throws(
      () => lease.acquire({ ...scope, image: "new" }, revision, "new/profile-1"),
      denied,
    );
    for (const wrong of Object.values(steps))
      if (wrong !== step) assert.throws(() => wrong(lease, revision), denied);
    assert.throws(() => step(lease, revision - 1), denied);
    const result = step(lease, revision);
    revision += 1;
    assert.equal(result.revision, revision);
    assert.deepEqual(result, lease.inspect(scope));
  }
  assert.deepEqual(lease.inspect(other), { phase: "idle", revision, run: null });
  assert.throws(() => lease.acquire(other, 0, version), denied);
  const next = lease.acquire(other, revision, version);
  assert(next.run > start.run);
  assert.deepEqual(next.launch, { kind: "restore", snapshot: "copy" });
});

for (const [phase, delayed] of Object.entries(steps)) {
  test("invalidation during " + phase + " holds the lease and discards any pending save", (t) => {
    const db = sqlite(t);
    const lease = namedProfile(db.open());
    const state = prepare(lease, phase);
    const held = lease.invalidate(scope, state.revision);
    const fresh = namedProfile(db.open());
    assert.deepEqual(fresh.inspect(scope), {
      phase: "quarantined",
      revision: state.revision + 1,
      run: state.run,
    });
    assert.throws(() => delayed(fresh, state.revision), denied);
    assert.throws(() => fresh.acquire(scope, held.revision, version), denied);
    assert.throws(() => fresh.acquire(other, held.revision, version), denied);
    assert.throws(() => fresh.stopped(other, held.revision), denied);
    const idle = fresh.stopped(scope, held.revision);
    const next = fresh.acquire(scope, idle.revision, version);
    assert.deepEqual(next.launch, { kind: "fresh" });
    assert(next.run > held.run);
    assert.throws(() => fresh.invalidate(scope, state.revision), denied);
    assert.throws(() => fresh.stopped(scope, held.revision), denied);
    assert.throws(() => delayed(fresh, state.revision), denied);
  });
}

for (const [name, key, expected] of [
  ["a lost restore reply cannot be replayed", version, { kind: "restore", snapshot: "copy" }],
  ["an incompatible copy is retired", "base/profile-2", { kind: "fresh" }],
]) {
  test(name, (t) => {
    const db = sqlite(t);
    const lease = namedProfile(db.open());
    const idle = prepare(lease);
    const start = lease.acquire(other, idle.revision, key);
    assert.deepEqual(start.launch, expected);
    const fresh = namedProfile(db.open());
    assert.equal(db.read("SELECT snapshot FROM named_profile")[0].snapshot, null);
    assert.deepEqual(fresh.inspect(other), {
      phase: "starting",
      run: start.run,
      revision: start.revision,
    });
    assert.throws(() => fresh.acquire(other, idle.revision, key), denied);
    const held = fresh.invalidate(other, start.revision);
    const released = fresh.stopped(other, held.revision);
    assert.deepEqual(fresh.acquire(scope, released.revision, version).launch, { kind: "fresh" });
  });
}

test("idle invalidation retires the saved copy and outstanding acquire requests", (t) => {
  const lease = namedProfile(sqlite(t).open());
  const idle = prepare(lease);
  const cleared = lease.invalidate(scope, idle.revision);
  assert.throws(() => lease.acquire(other, idle.revision, version), denied);
  assert.deepEqual(lease.acquire(other, cleared.revision, version).launch, { kind: "fresh" });
});

test("invalid keys, scopes and snapshot handles cannot advance a lease", (t) => {
  const lease = namedProfile(sqlite(t).open());
  const invalid = [undefined, 1, "", "x".repeat(257), "a\0b", "\ud800"];
  for (const value of invalid) {
    for (const field of ["owner", "profile", "task", "authorization"])
      assert.throws(() => lease.acquire({ ...scope, [field]: value }, 0, version), denied);
    assert.throws(() => lease.acquire(scope, 0, value), denied);
  }
  const saving = prepare(lease, "saving");
  for (const value of invalid)
    assert.throws(() => lease.saved(scope, saving.revision, value), denied);
  assert.deepEqual(lease.inspect(scope), saving);
});
