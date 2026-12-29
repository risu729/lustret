import assert from "node:assert/strict";
import { test } from "node:test";
import { probe, runProbe, startProbe } from "./gateway-probe.mjs";

function site({ opened = Promise.resolve(), answer, close = async () => {} } = {}) {
  const asked = [];
  const connect = (address) => {
    asked.push(address);
    const { readable, writable } = new TransformStream();
    answer?.(writable).catch(() => {});
    return { opened, readable, writable: new WritableStream(), close };
  };
  return { asked, connect };
}
const speaks = () => site({ answer: (end) => end.getWriter().write(new Uint8Array(3)) });
const closes = () => site({ answer: (end) => end.close() });
const refuses = () => site({ opened: Promise.reject(new Error("synthetic")) });

test("only bytes from the other side count as an answer", async () => {
  for (const [route, opened, end] of [
    [speaks(), true, "bytes"],
    [closes(), true, "closed"],
    [refuses(), false, "failed"],
    [site(), true, "silent"],
    [site({ opened: new Promise(() => {}) }), false, "silent"],
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- The cases share the clock.
    const { ms, ...result } = await probe(route, "192.0.2.1:22", { limit: 20 });
    assert.deepEqual(result, { opened, end });
    assert.equal(typeof ms, "number");
  }
});

test("a round tries each target on its own network and logs no address", async () => {
  const lines = [];
  const [usual, second] = [speaks(), closes()];
  const list =
    "default=192.0.2.1:22 second=[2001:db8::1]:80 second=a.example.net:80 gone=x:1 192.0.2.7:22 192.0.2.8=second:80\n";
  await runProbe(
    { NETWORK: usual, NETWORK_second: second, PROBE_TARGETS: list },
    (_, { round, ms = 0, ...line }) => {
      assert.equal(typeof round + typeof ms, "stringnumber");
      lines.push(line);
    },
    { limit: 20 },
  );
  assert.deepEqual(
    lines.toSorted((a, b) => a.target - b.target),
    [
      { network: "default", target: 1, opened: true, end: "bytes" },
      { network: "second", target: 2, opened: true, end: "closed" },
      { network: "second", target: 3, opened: true, end: "closed" },
      { network: "gone", target: 4, end: "no route" },
      { target: 5, end: "malformed" },
      { target: 6, end: "malformed" },
    ],
  );
  assert.deepEqual(usual.asked, ["192.0.2.1:22"]);
  assert.deepEqual(second.asked, ["[2001:db8::1]:80", "a.example.net:80"]);
});

test("one round runs at a time and stops if its connections do not close", async () => {
  const ends = [];
  const stuck = site({ opened: new Promise(() => {}), close: () => new Promise(() => {}) });
  const env = { NETWORK: stuck, PROBE_TARGETS: Array(9).fill("default=192.0.2.1:22").join(" ") };
  const run = () => runProbe(env, (_, { end }) => ends.push(end), { limit: 20 });
  await Promise.all([run(), run()]);
  assert.deepEqual(ends, [...Array(6).fill("silent"), ...Array(3).fill("not tried")]);
});

test("a round that takes too long says so and lets the next one start", async () => {
  const env = { NETWORK: site(), PROBE_TARGETS: Array(6).fill("default=192.0.2.1:22").join(" ") };
  const ends = [];
  const run = () => runProbe(env, (_, { end }) => ends.push(end), { limit: 30, deadline: 20 });
  const expected = [...Array(4).fill("silent"), ...Array(2).fill("not tried")];
  await run();
  assert.deepEqual(ends, expected);
  await run();
  assert.deepEqual(ends, [...expected, ...expected]);
});

test("only the request for the probe's own page starts a round", async () => {
  const work = [];
  const lines = [];
  const env = { NETWORK: speaks(), PROBE_TARGETS: "default=192.0.2.1:22" };
  const more = {
    env,
    waitUntil: (one) => work.push(one),
    log: (...line) => lines.push(line),
  };
  const ask = (to) => startProbe(new Request(`http://network.lustret.internal/?to=${to}`), more);
  for (const to of ["", "example.com:80", "gateway-probe.example.com:443", "192.0.2.9:80"])
    assert.equal(ask(to), null);
  assert.deepEqual(work, []);
  assert.equal(ask("gateway-probe.example.com%3A80").status, 502);
  await Promise.all(work);
  assert.equal(lines.length, 1);
  assert.deepEqual(env.NETWORK.asked, ["192.0.2.1:22"]);
});
