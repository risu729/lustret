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

test("no field replaces the message, and an error that is false is none", (t) => {
  const lines = written(t, "log");
  logger({ message: "other" })("started", { message: "another", error: false });
  assert.deepEqual(lines(), [{ message: "started" }]);
});

test("only an error in plain words keeps its text", (t) => {
  const lines = written(t, "error");
  const log = logger();
  const kept = [
    "Lost browser",
    "Network connection lost.",
    "Durable Object reset because its code was updated.",
    "FILES_HOST is not set",
    "Unknown caller (ERR_JWS_SIGNATURE_VERIFICATION_FAILED)",
    "Unknown caller (no token)",
  ];
  const hidden = [
    "",
    "secret",
    "Failed to parse https://example.test/?secret",
    "Failed to reach shop.example",
    "Invalid header authorization: Bearer secret",
    "Unknown account owner@example.test",
    'Expected string, received "secret"',
    "Invalid claim eyJhbGciOiJSUzIeyJzdWIiOiJzZWNyZXQ",
    "Card 4242 refused",
    "Two\nlines",
    `Long${" word".repeat(20)}`,
  ];
  for (const text of [...kept, ...hidden]) log("failed", { error: new Error(text) });
  log("failed", { error: Object.assign(new Error("text"), { name: "https://example.test" }) });
  assert.deepEqual(
    lines().map(({ error }) => error),
    [...kept, ...hidden.map(() => "Error"), "Error"],
  );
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
