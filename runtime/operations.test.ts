import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "vitest";
import { refusals } from "../mcp/tools.ts";
import { operations } from "./operations.ts";
import type { Refusal } from "./refusal.ts";
import { sqlite } from "./test-storage.ts";
import { taskTables } from "./task-tables.ts";
import { unnamedProfile } from "./unnamed.ts";

const denied = /Unavailable operation/u;
const fingerprint = (text) => createHash("sha256").update(text).digest("hex");
const ended = { failed: false, personNeeded: false };
const click = fingerprint("synthetic script");
const read = fingerprint("observe fixture");
const open = (t) => {
  const db = sqlite(t, taskTables);
  const ledger = operations(db.open());
  const { next: id } = ledger.open();
  return { db, ledger, id, restart: () => operations(db.open()) };
};

test("one admission and one dispatch even if the client retries under a new RPC ID", (t) => {
  const { ledger, id } = open(t);
  assert.throws(() => ledger.accept(crypto.randomUUID(), click), denied);
  const admitted = ledger.accept(id, click);
  assert.deepEqual(admitted, {
    accepted: true,
    operation: { id, phase: "accepted", failed: null, personNeeded: null },
    next: null,
    firstUnknown: null,
  });
  assert.throws(() => ledger.accept(id, read), denied);
  assert.throws(() => ledger.complete(id, ended), denied);
  for (let i = 0; i < 24; i++) assert.equal(ledger.accept(id, click).accepted, false);
  ledger.dispatch(id);
  assert.equal(ledger.accept(id, click).operation.phase, "dispatched");
  assert.throws(() => ledger.dispatch(id), denied);
  assert.equal(ledger.status().next, null);
  const completed = ledger.complete(id, ended);
  assert.notEqual(completed.next, id);
  assert.equal(completed.operation.phase, "completed");
  assert.throws(() => ledger.cancel(id), denied);
  assert.deepEqual(ledger.accept(id, click), { accepted: false, ...completed });
  assert.equal(ledger.accept(completed.next, click).accepted, true);
  assert.equal(ledger.status(id).operation.phase, "completed");
  assert.equal(ledger.status(id).next, null);
});

test("a failed write cannot consume the next ID or leave a partial acceptance", (t) => {
  const db = sqlite(t, taskTables);
  const storage = db.open();
  const ledger = operations(storage);
  const { next: id } = ledger.open();
  storage.sql.exec(
    "CREATE TRIGGER fail BEFORE UPDATE OF next_id ON operation_task BEGIN SELECT RAISE(ABORT, 'simulated failure'); END",
  );
  assert.throws(() => ledger.accept(id, click), /simulated failure/u);
  storage.sql.exec("DROP TRIGGER fail");
  assert.deepEqual(ledger.status(), { operation: null, next: id, firstUnknown: null });
  assert.equal(operations(db.open()).accept(id, click).accepted, true);
});

for (const dispatched of [false, true]) {
  test(`cancel ${dispatched ? "after" : "before"} dispatch never sends a command on replay`, (t) => {
    let { ledger, restart, id } = open(t);
    ledger.accept(id, click);
    if (dispatched) ledger.dispatch(id);
    ledger.cancel(id);
    ledger = restart();
    const reply = ledger.accept(id, click);
    assert.equal(reply.accepted, false);
    assert.equal(reply.operation.phase, dispatched ? "unknown" : "cancelled");
    assert.equal(reply.firstUnknown, dispatched ? id : null);
    assert.throws(() => ledger.dispatch(id), denied);
    assert.throws(() => ledger.complete(id, ended), denied);
    assert.throws(() => ledger.accept(id, read), denied);
    if (dispatched) assert.throws(() => ledger.accept(reply.next, click), denied);
    const next = reply.next;
    assert.equal(ledger.accept(next, read).accepted, true);
    ledger.dispatch(next);
    const observed = ledger.complete(next, ended);
    assert.equal(observed.firstUnknown, dispatched ? id : null);
    ledger = restart();
    assert.deepEqual(ledger.status(), observed);
    if (dispatched) assert.throws(() => ledger.accept(observed.next, click), denied);
    else assert.equal(ledger.accept(observed.next, click).accepted, true);
  });
}

test("an invalid fingerprint and an unknown operation change nothing", (t) => {
  const { ledger, id } = open(t);
  for (const digest of [false, [], "", "synthetic script", "x".repeat(64), click + "\n"])
    assert.throws(() => ledger.accept(id, digest as string), denied);
  assert.throws(() => ledger.status(id), denied);
  assert.equal(ledger.accept(id, click).accepted, true);
  ledger.dispatch(id);
  assert.equal(ledger.status().operation.phase, "dispatched");
});

test("multiple unknowns survive a profile save and restore without exposing raw input", (t) => {
  const db = sqlite(t, taskTables);
  const storage = db.open();
  const profile = unnamedProfile(storage);
  const ledger = operations(storage);
  const rev = profile.start();
  const { next: a } = ledger.open();
  ledger.accept(a, click);
  ledger.dispatch(a);
  const { next: b } = ledger.cancel(a);
  ledger.accept(b, read);
  ledger.dispatch(b);
  assert.equal(ledger.cancel(b).firstUnknown, a);
  const saved = profile.saved(profile.beginIdleStop(rev), "snapshot");
  const restored = db.open();
  const nextProfile = unnamedProfile(restored);
  const controller = operations(restored);
  nextProfile.restored(nextProfile.resume(saved).revision);
  const status = controller.status();
  assert.equal(status.firstUnknown, a);
  assert.equal(status.operation.id, b);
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
    assert.equal(ledger.accept(id, ...rest).accepted, true);
    ledger.dispatch(id);
    return ledger.cancel(id).next;
  };
  assert.throws(() => ledger.accept(first, click, crypto.randomUUID()), denied);
  const second = lose(first, click);
  for (const repeats of [undefined, null, "", second, crypto.randomUUID(), true])
    assert.throws(() => ledger.accept(second, click, repeats as string), denied);
  // The marker must belong to the same normalized operation.
  assert.throws(() => ledger.accept(second, read, first), denied);
  assert.equal(ledger.status().next, second);

  // A lost repeat is itself unknown. The oldest one is still reported.
  const third = lose(second, click, first);
  assert.equal(ledger.status().firstUnknown, first);
  assert.throws(() => ledger.accept(third, click), denied);
  assert.throws(() => ledger.accept(third, click, first), {
    message: "Unavailable operation",
    reason: "unknown_outcome",
    operation: second,
  });

  const later = restart();
  assert.equal(later.accept(third, click, second).accepted, true);
  // A replay returns the receipt only with the same marker.
  assert.equal(later.accept(third, click, second).accepted, false);
  assert.throws(() => later.accept(third, click), denied);
  later.dispatch(third);
  const done = later.complete(third, ended);
  assert.equal(done.firstUnknown, first);
  assert.equal(later.status(second).operation.phase, "unknown");
  // A success does not tell what happened to the earlier attempts.
  assert.throws(() => later.accept(done.next, click), denied);
});

for (const when of ["before open", "accepted", "dispatched"]) {
  test(`close ${when} prevents restart and late commands`, (t) => {
    const db = sqlite(t, taskTables);
    const ledger = operations(db.open());
    let id;
    if (when !== "before open") {
      id = ledger.open().next;
      ledger.accept(id, click);
      if (when === "dispatched") ledger.dispatch(id);
    }
    ledger.end();
    const restored = operations(db.open());
    restored.end();
    for (const action of [
      () => restored.open(),
      () => restored.status(),
      () => restored.accept(id, click),
      () => restored.dispatch(id),
      () => restored.complete(id, ended),
    ])
      assert.throws(action, denied);
    const row = db.read("SELECT phase FROM operations")[0];
    if (id) assert.equal(row.phase, when === "accepted" ? "cancelled" : "unknown");
    else assert.equal(row, undefined);
  });
}

test("status can tell how a completed operation ended after a restart", (t) => {
  const { ledger, id, restart } = open(t);
  ledger.accept(id, click);
  ledger.dispatch(id);
  for (const outcome of [{}, { failed: true }, { failed: 1, personNeeded: 0 }])
    assert.throws(() => ledger.complete(id, outcome as typeof ended), denied);
  const { next } = ledger.complete(id, { failed: true, personNeeded: false });
  ledger.accept(next, read);
  ledger.dispatch(next);
  ledger.complete(next, { failed: false, personNeeded: true });
  const later = restart();
  assert.deepEqual(later.status(id).operation, {
    id,
    phase: "completed",
    failed: true,
    personNeeded: false,
  });
  assert.deepEqual(later.accept(next, read).operation, {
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
  refused("no_task", () => operations(sqlite(t, taskTables).open()).status());
  refused("no_operation", () => ledger.status(id));
  refused("no_operation", () => ledger.cancel(id));
  refused("stale_operation", () => ledger.accept(other, click));
  refused("nothing_to_repeat", () => ledger.accept(id, click, other));
  ledger.accept(id, click);
  ledger.dispatch(id);
  refused("busy", () => ledger.accept(other, read));
  refused("stale_operation", () => ledger.accept(id, read));
  const { next: second } = ledger.cancel(id);
  refused("not_running", () => ledger.cancel(id));
  refused("unknown_outcome", () => ledger.accept(second, click), id);
  refused("nothing_to_repeat", () => ledger.accept(second, read, id));
  ledger.end();
  refused("no_task", () => ledger.status());
});
