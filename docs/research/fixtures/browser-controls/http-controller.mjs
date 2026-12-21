// One fixed operation, only in the isolated restart experiment.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { operations } from "../../../../runtime/operations.mjs";
import { nodeStorage } from "../../../../runtime/test-storage.mjs";
assert.equal(import.meta.dirname, "/controls");
assert.equal(process.cwd(), "/work");
assert(process.connected);
const db = new DatabaseSync("operations.sqlite");
const ledger = operations(nodeStorage(db));
const scope = { owner: "synthetic", task: "trial", authorization: "one" };
const digest = createHash("sha256").update("click the one synthetic button").digest("hex");
process.once("message", (prior) => {
  if (prior !== null) ledger.recover(scope);
  const id = prior ?? ledger.open(scope).next;
  const receipt = ledger.accept(scope, id, digest);
  if (receipt.accepted) {
    ledger.dispatch(scope, id);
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
