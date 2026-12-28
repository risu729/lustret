import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { probe, requested, runTrial } from "./gateway-trial.mjs";

function site({ opened = Promise.resolve(), answer }) {
  const { readable, writable } = new TransformStream();
  return {
    connect: () => ({
      opened,
      writable: new WritableStream(),
      readable,
      close: async () => {},
      ...(answer && answer(writable)),
    }),
  };
}

const speaks = site({
  answer: (writable) => {
    writable
      .getWriter()
      .write(new Uint8Array([22, 3, 3]))
      .catch(assert.fail);
  },
});
const closes = site({
  answer: (writable) => {
    writable.close().catch(assert.fail);
  },
});
const refuses = site({ opened: Promise.reject(new Error("refused")) });

const blocked = "own.example.org";
const ask = (to) => requested(to, blocked);

test("only bytes from the site count as an answer", async () => {
  for (const [route, opened, end] of [
    [speaks, true, "handshake"],
    [closes, true, "closed"],
    [refuses, false, "failed"],
    [site({}), true, "silent"],
    [site({ opened: new Promise(() => {}) }), false, "silent"],
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- The cases share the clock.
    const { ms, ...result } = await probe(route, "192.0.2.1:443", { limit: 20 });
    assert.deepEqual(result, { opened, end });
    assert.equal(typeof ms, "number");
  }
});

test("a round tries every target on every network and logs no address", async () => {
  const lines = [];
  const targets = ask("gateway-trial.example.com:80");
  await runTrial(targets, { trial: refuses, default: refuses }, (...line) => lines.push(line), {
    limit: 20,
  });
  assert.equal(lines.length, 20);
  assert.equal(new Set(lines.map(([, { round }]) => round)).size, 1);
  // The random ID of the round can contain any of these digits.
  const rest = JSON.stringify(lines).replaceAll(lines[0][1].round, "");
  assert.doesNotMatch(rest, /8\.8|9\.9|2620|2001|149|quad9|google/u);
});

test("a round waits for its connections to close", async () => {
  const ends = [];
  const slow = {
    connect: () => ({ ...refuses.connect(), close: () => delay(5) }),
  };
  await runTrial(
    ask("gateway-trial.example.com:80"),
    { trial: slow, default: slow },
    (_, { end }) => ends.push(end),
  );
  assert.deepEqual(ends, Array(20).fill("failed"));
});

test("connections that never close leave the rest of a round untried", async () => {
  const ends = [];
  const { connect } = site({ opened: new Promise(() => {}) });
  const stuck = { connect: () => ({ ...connect(), close: () => new Promise(() => {}) }) };
  await runTrial(
    ask("gateway-trial.example.com:80"),
    { trial: stuck, default: stuck },
    (_, { end }) => ends.push(end),
    { limit: 20 },
  );
  assert.deepEqual(ends, [...Array(6).fill("silent"), ...Array(14).fill("not tried")]);
});

test("one round runs at a time, and never to a private address", async () => {
  const lines = [];
  const run = (answers) =>
    runTrial(
      ask("shop.example.net.gateway-trial.example.com:80"),
      { trial: refuses },
      (line) => lines.push(line),
      {
        limit: 20,
        find: async () => answers,
      },
    );
  await run(["10.0.0.1", "8.8.8.8"]);
  await run([]);
  assert.equal(lines.length, 0);
  await Promise.all([run(["8.8.8.8"]), run(["8.8.8.8"])]);
  assert.equal(lines.length, 1);
  await assert.rejects(run(null));
  await run(["8.8.8.8"]);
  assert.equal(lines.length, 2);
});

test("a guest asks for a round, or for one public name", () => {
  assert.deepEqual(ask("shop.example.net.gateway-trial.example.com:80"), [
    ["asked", "name", "shop.example.net:443"],
  ]);
  for (const host of ["own.example.org", "nas.internal", "10.0.0.1"])
    assert.deepEqual(ask(`${host}.gateway-trial.example.com:80`), []);
  for (const to of [null, "example.com:80", "gateway-trial.example.com:443"])
    assert.equal(ask(to), null);
});
