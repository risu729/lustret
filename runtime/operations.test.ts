import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "vitest";
import { refusals } from "../mcp/tools.ts";
import { operations } from "./operations.ts";
import type { Refusal } from "./refusal.ts";
import { sqlite } from "./test-storage.ts";
import { unnamedProfile } from "./unnamed.ts";

const scope = Object.freeze({ owner: "one", task: "first", authorization: "current" });
const denied = /Unavailable operation/u;
const fingerprint = (text) => createHash("sha256").update(text).digest("hex");
const ended = { failed: false, personNeeded: false };
const click = fingerprint("synthetic script");
const read = fingerprint("observe fixture");
const open = (t) => {
  const db = sqlite(t);
  const ledger = operations(db.open());
  const { next: id } = ledger.open(scope);
  return { db, ledger, id, restart: () => operations(db.open()) };
};

test("one admission and one dispatch even if the client retries under a new RPC ID", (t) => {
  const { ledger, id } = open(t);
  assert.throws(() => ledger.accept(scope, crypto.randomUUID(), click), denied);
  const admitted = ledger.accept(scope, id, click);
  assert.deepEqual(admitted, {
    accepted: true,
    operation: { id, phase: "accepted", failed: null, personNeeded: null },
    next: null,
    firstUnknown: null,
  });
  assert.throws(() => ledger.accept(scope, id, read), denied);
  assert.throws(() => ledger.complete(scope, id, ended), denied);
  for (let i = 0; i < 24; i++) assert.equal(ledger.accept(scope, id, click).accepted, false);
  ledger.dispatch(scope, id);
  assert.equal(ledger.accept(scope, id, click).operation.phase, "dispatched");
  assert.throws(() => ledger.dispatch(scope, id), denied);
  assert.equal(ledger.status(scope).next, null);
  const completed = ledger.complete(scope, id, ended);
  assert.notEqual(completed.next, id);
  assert.equal(completed.operation.phase, "completed");
  assert.throws(() => ledger.cancel(scope, id), denied);
  assert.deepEqual(ledger.accept(scope, id, click), { accepted: false, ...completed });
  assert.equal(ledger.accept(scope, completed.next, click).accepted, true);
  assert.equal(ledger.status(scope, id).operation.phase, "completed");
  assert.equal(ledger.status(scope, id).next, null);
});

test("a failed write cannot consume the next ID or leave a partial acceptance", (t) => {
  const db = sqlite(t);
  const storage = db.open();
  const ledger = operations(storage);
  const { next: id } = ledger.open(scope);
  storage.sql.exec(
    "CREATE TRIGGER fail BEFORE UPDATE OF next_id ON operation_task BEGIN SELECT RAISE(ABORT, 'simulated failure'); END",
  );
  assert.throws(() => ledger.accept(scope, id, click), /simulated failure/u);
  storage.sql.exec("DROP TRIGGER fail");
  assert.deepEqual(ledger.status(scope), { operation: null, next: id, firstUnknown: null });
  assert.equal(operations(db.open()).accept(scope, id, click).accepted, true);
});

for (const reason of ["cancel", "restart"]) {
  for (const dispatched of [false, true]) {
    test(`${reason} ${dispatched ? "after" : "before"} dispatch never sends a command on replay`, (t) => {
      let { ledger, restart, id } = open(t);
      ledger.accept(scope, id, click);
      if (dispatched) ledger.dispatch(scope, id);
      if (reason === "cancel") ledger.cancel(scope, id);
      ledger = restart();
      ledger.recover(scope);
      ledger.recover(scope);
      const reply = ledger.accept(scope, id, click);
      assert.equal(reply.accepted, false);
      assert.equal(reply.operation.phase, dispatched ? "unknown" : "cancelled");
      assert.equal(reply.firstUnknown, dispatched ? id : null);
      assert.throws(() => ledger.dispatch(scope, id), denied);
      assert.throws(() => ledger.complete(scope, id, ended), denied);
      assert.throws(() => ledger.accept(scope, id, read), denied);
      if (dispatched) assert.throws(() => ledger.accept(scope, reply.next, click), denied);
      else assert.throws(() => ledger.reconcile(scope, id), denied);
      const next = reply.next;
      assert.equal(ledger.accept(scope, next, read).accepted, true);
      ledger.dispatch(scope, next);
      const observed = ledger.complete(scope, next, ended);
      assert.equal(observed.firstUnknown, dispatched ? id : null);
      ledger = restart();
      assert.deepEqual(ledger.status(scope), observed);
      if (dispatched) {
        assert.throws(() => ledger.accept(scope, observed.next, click), denied);
        assert.equal(ledger.reconcile(scope, id).firstUnknown, null);
      }
      assert.equal(ledger.accept(scope, observed.next, click).accepted, true);
    });
  }
}

test("other scopes cannot observe status, affect progress or close the task", (t) => {
  const { ledger, id } = open(t);
  for (const change of [
    { owner: "other" },
    { task: "second" },
    { authorization: "old" },
    { task: "" },
  ]) {
    const other = { ...scope, ...change };
    for (const action of [
      () => ledger.open(other),
      () => ledger.status(other),
      () => ledger.accept(other, id, click),
      () => ledger.recover(other),
      () => ledger.end(other),
    ])
      assert.throws(action, denied);
  }
  for (const digest of [false, [], "", "synthetic script", "x".repeat(64), click + "\n"])
    assert.throws(() => ledger.accept(scope, id, digest as string), denied);
  assert.throws(() => ledger.status(scope, id), denied);
  assert.equal(ledger.accept(scope, id, click).accepted, true);
  const other = { ...scope, owner: "other" };
  assert.throws(() => ledger.cancel(other, id), denied);
  assert.throws(() => ledger.dispatch(other, id), denied);
  ledger.dispatch(scope, id);
  assert.throws(() => ledger.complete(other, id, ended), denied);
  assert.throws(() => ledger.reconcile(other, id), denied);
  assert.equal(ledger.status(scope).operation.phase, "dispatched");
});

test("multiple unknowns survive a profile save and restore without exposing raw input", (t) => {
  const db = sqlite(t);
  const storage = db.open();
  const profile = unnamedProfile(storage);
  const ledger = operations(storage);
  const rev = profile.start(scope);
  const { next: a } = ledger.open(scope);
  ledger.accept(scope, a, click);
  ledger.dispatch(scope, a);
  const { next: b } = ledger.cancel(scope, a);
  ledger.accept(scope, b, read);
  ledger.dispatch(scope, b);
  assert.equal(ledger.cancel(scope, b).firstUnknown, a);
  const saved = profile.saved(scope, profile.beginIdleStop(scope, rev), "snapshot");
  const restored = db.open();
  const nextProfile = unnamedProfile(restored);
  const controller = operations(restored);
  controller.recover(scope);
  nextProfile.restored(scope, nextProfile.resume(scope, saved).revision);
  const status = controller.status(scope);
  assert.equal(status.firstUnknown, a);
  assert.equal(status.operation.id, b);
  assert.equal(controller.reconcile(scope, a).firstUnknown, b);
  assert.equal(controller.reconcile(scope, b).firstUnknown, null);
  assert.equal(controller.status(scope).next, status.next);
  const rows = db.read("SELECT * FROM operations");
  assert.equal(rows.length, 2);
  assert.deepEqual(Object.keys(rows[0]), [
    "seq",
    "id",
    "digest",
    "repeats",
    "phase",
    "failed",
    "person_needed",
  ]);
  assert(!JSON.stringify(rows).includes("synthetic script"));
  assert(!JSON.stringify(status).includes(read));
});

test("an unknown operation repeats only when the caller names the latest one", (t) => {
  const { ledger, id: first, restart } = open(t);
  const lose = (id: string, ...rest: [string, string?]) => {
    assert.equal(ledger.accept(scope, id, ...rest).accepted, true);
    ledger.dispatch(scope, id);
    return ledger.cancel(scope, id).next;
  };
  assert.throws(() => ledger.accept(scope, first, click, crypto.randomUUID()), denied);
  const second = lose(first, click);
  for (const repeats of [undefined, null, "", second, crypto.randomUUID(), true])
    assert.throws(() => ledger.accept(scope, second, click, repeats as string), denied);
  // The marker must belong to the same normalized operation.
  assert.throws(() => ledger.accept(scope, second, read, first), denied);
  assert.equal(ledger.status(scope).next, second);

  // A lost repeat is itself unknown. The oldest one is still reported.
  const third = lose(second, click, first);
  assert.equal(ledger.status(scope).firstUnknown, first);
  assert.throws(() => ledger.accept(scope, third, click), denied);
  assert.throws(() => ledger.accept(scope, third, click, first), {
    message: "Unavailable operation",
    reason: "unknown_outcome",
    operation: second,
  });

  const later = restart();
  assert.equal(later.accept(scope, third, click, second).accepted, true);
  // A replay returns the receipt only with the same marker.
  assert.equal(later.accept(scope, third, click, second).accepted, false);
  assert.throws(() => later.accept(scope, third, click), denied);
  later.dispatch(scope, third);
  const done = later.complete(scope, third, ended);
  assert.equal(done.firstUnknown, first);
  assert.equal(later.status(scope, second).operation.phase, "unknown");
  // A success does not tell what happened to the earlier attempts.
  assert.throws(() => later.accept(scope, done.next, click), denied);
});

for (const when of ["before open", "accepted", "dispatched"]) {
  test(`close ${when} prevents restart and late commands`, (t) => {
    const db = sqlite(t);
    const ledger = operations(db.open());
    let id;
    if (when !== "before open") {
      id = ledger.open(scope).next;
      ledger.accept(scope, id, click);
      if (when === "dispatched") ledger.dispatch(scope, id);
    }
    ledger.end(scope);
    const restored = operations(db.open());
    restored.end(scope);
    for (const action of [
      () => restored.open(scope),
      () => restored.status(scope),
      () => restored.accept(scope, id, click),
      () => restored.recover(scope),
      () => restored.dispatch(scope, id),
      () => restored.complete(scope, id, ended),
    ])
      assert.throws(action, denied);
    const row = db.read("SELECT phase FROM operations")[0];
    if (id) assert.equal(row.phase, when === "accepted" ? "cancelled" : "unknown");
    else assert.equal(row, undefined);
  });
}

test("status can tell how a completed operation ended after a restart", (t) => {
  const { ledger, id, restart } = open(t);
  ledger.accept(scope, id, click);
  ledger.dispatch(scope, id);
  for (const outcome of [{}, { failed: true }, { failed: 1, personNeeded: 0 }])
    assert.throws(() => ledger.complete(scope, id, outcome as typeof ended), denied);
  const { next } = ledger.complete(scope, id, { failed: true, personNeeded: false });
  ledger.accept(scope, next, read);
  ledger.dispatch(scope, next);
  ledger.complete(scope, next, { failed: false, personNeeded: true });
  const later = restart();
  assert.deepEqual(later.status(scope, id).operation, {
    id,
    phase: "completed",
    failed: true,
    personNeeded: false,
  });
  assert.deepEqual(later.accept(scope, next, read).operation, {
    id: next,
    phase: "completed",
    failed: false,
    personNeeded: true,
  });
});

const refused = (reason: string, action: () => unknown, operation?: string) => {
  assert(Object.hasOwn(refusals, reason));
  assert.throws(action, (error: Refusal) => {
    assert.deepEqual([error.reason, error.operation], [reason, operation]);
    return true;
  });
};

test("every refusal has a reason that the public tools can explain", (t) => {
  const { ledger, id } = open(t);
  const other = crypto.randomUUID();
  refused("no_task", () => ledger.status({ ...scope, task: "second" }));
  refused("no_operation", () => ledger.status(scope, id));
  refused("no_operation", () => ledger.cancel(scope, id));
  refused("stale_operation", () => ledger.accept(scope, other, click));
  refused("nothing_to_repeat", () => ledger.accept(scope, id, click, other));
  ledger.accept(scope, id, click);
  ledger.dispatch(scope, id);
  refused("busy", () => ledger.accept(scope, other, read));
  refused("stale_operation", () => ledger.accept(scope, id, read));
  const { next: second } = ledger.cancel(scope, id);
  refused("not_running", () => ledger.cancel(scope, id));
  refused("unknown_outcome", () => ledger.accept(scope, second, click), id);
  refused("nothing_to_repeat", () => ledger.accept(scope, second, read, id));
  ledger.end(scope);
  refused("no_task", () => ledger.status(scope));
});
