import assert from "node:assert/strict";
import { test } from "node:test";
import { logger } from "./log.mjs";

const written = (t, name) => {
  const { mock } = t.mock.method(console, name, () => {});
  return () => mock.calls.flatMap(({ arguments: args }) => args);
};

test("a line has the fields of its logger and its own", (t) => {
  const lines = written(t, "log");
  const log = logger({ task: "a" });
  log("started");
  log("ended", { ms: 5 });
  assert.deepEqual(lines(), [
    { message: "started", task: "a" },
    { message: "ended", task: "a", ms: 5 },
  ]);
});

test("an error names what caused it, without a message that can quote its input", (t) => {
  const lines = written(t, "error");
  const log = logger();
  let quoting;
  try {
    JSON.parse("secret");
  } catch (error) {
    quoting = error;
  }
  assert.match(quoting.message, /secret/u);
  log("failed", { ms: 5, error: new Error("Unavailable", { cause: quoting }) });
  log("failed", { error: "secret" });
  log("failed", { error: true });
  assert.deepEqual(lines(), [
    { message: "failed", ms: 5, error: "Unavailable < SyntaxError" },
    { message: "failed", error: "unknown" },
    { message: "failed" },
  ]);
});
