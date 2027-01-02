// One fixed operation, only in the isolated restart experiment.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { migrate } from "../../../../runtime/migrations.ts";
import { operations } from "../../../../runtime/operations.ts";
import { taskTables } from "../../../../runtime/task-tables.ts";
import { nodeStorage } from "../../../../runtime/test-storage.ts";
assert.equal(import.meta.dirname, "/controls");
assert.equal(process.cwd(), "/work");
assert(process.connected);
const db = new DatabaseSync("operations.sqlite");
const ledger = operations(migrate(nodeStorage(db), taskTables));
const digest = createHash("sha256").update("click the one synthetic button").digest("hex");
process.once("message", (prior) => {
  if (prior !== null) ledger.cancel(prior);
  const id = prior ?? ledger.open().next;
  const receipt = ledger.accept(id, digest);
  if (receipt.accepted) {
    ledger.dispatch(id);
    // Stay alive until the destination observes the click. The harness kills
    // us while the connection is open and before completion can be recorded.
    process.on("message", () => assert.fail("No reply expected"));
    process.send({ id, dispatch: true });
  } else {
    assert.equal(receipt.operation.phase, "unknown");
    assert.equal(receipt.firstUnknown, id);
    db.close();
    process.send({ id, dispatch: false });
    process.disconnect();
  }
});
