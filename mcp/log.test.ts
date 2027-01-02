import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { logger } from "./log.ts";

const written = (name: "log" | "error") => {
  const { mock } = vi.spyOn(console, name).mockImplementation(() => {});
  return (): { message: string; error?: unknown }[] => mock.calls.flat();
};

test("a line has the fields of its logger and its own", () => {
  const lines = written("log");
  const log = logger({ task: "a" });
  log("started");
  log("ended", { ms: 5 });
  assert.deepEqual(lines(), [
    { message: "started", task: "a" },
    { message: "ended", task: "a", ms: 5 },
  ]);
});

test("no field replaces the message, and an error that is false is none", () => {
  const lines = written("log");
  logger({ message: "other" })("started", { message: "another", error: false });
  assert.deepEqual(lines(), [{ message: "started" }]);
});

test("the text of an error ends where a value can begin", () => {
  const lines = written("error");
  const log = logger();
  const kept = [
    "Lost browser",
    "Network connection lost.",
    "Durable Object reset because its code was updated.",
    "exec() cannot be called on a container that is not running.",
    "FILES_HOST is not set",
    "Unknown caller (ERR_JWS_SIGNATURE_VERIFICATION_FAILED)",
    "Unknown caller (no token)",
  ];
  const cut = {
    "": "Error",
    secret: "Error",
    "https://example.test/?secret is not valid": "Error",
    "Failed to parse https://example.test/?secret": "Failed to parse …",
    "Failed to reach shop.example in time": "Failed to reach …",
    "Invalid header authorization: Bearer secret": "Invalid header …",
    "Unknown account owner@example.test": "Unknown account …",
    'Expected string, received "secret"': "Expected string, received …",
    "Invalid claim eyJhbGciOiJSUzIeyJzdWIiOiJzZWNyZXQ": "Invalid claim …",
    "Two lines\nsecret": "Error",
    "Container exited with unexpected exit code: 137": "Container exited with unexpected exit …",
    "internal error; reference = secret": "internal error; reference …",
    "get: We encountered an internal error. Please try again. (10001)":
      "get: We encountered an internal error. Please try again. …",
    [Array.from({ length: 21 }, () => "word").join(" ")]:
      `${Array.from({ length: 20 }, () => "word").join(" ")} …`,
  };
  for (const text of [...kept, ...Object.keys(cut)]) log("failed", { error: new Error(text) });
  log("failed", { error: Object.assign(new Error("text"), { name: "https://example.test" }) });
  assert.deepEqual(
    lines().map(({ error }) => error),
    [...kept, ...Object.values(cut), "Error"],
  );
});

test("an error names what caused it, without a message that can quote its input", () => {
  const lines = written("error");
  const log = logger();
  let quoting: unknown;
  try {
    JSON.parse("secret");
  } catch (error) {
    quoting = error;
  }
  assert(quoting instanceof Error);
  assert.match(quoting.message, /secret/u);
  log("failed", { ms: 5, error: new Error("Lost browser", { cause: quoting }) });
  log("failed", { error: "secret" });
  log("failed", { error: true });
  assert.deepEqual(lines(), [
    { message: "failed", ms: 5, error: "Lost browser < SyntaxError" },
    { message: "failed", error: "unknown" },
    { message: "failed" },
  ]);
});
