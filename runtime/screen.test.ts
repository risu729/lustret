import assert from "node:assert/strict";
import { setImmediate as turn } from "node:timers/promises";
import { test } from "vitest";
import { keepScreen } from "./screen.ts";

// Each start takes the next answer: whether it works, or a promise of that.
function setup(...answers: (boolean | Promise<boolean>)[]) {
  const log = [];
  const state = {
    log,
    numbers: [],
    crash: undefined as () => void,
    ending: undefined as () => Promise<unknown>,
  };
  const screen = keepScreen({
    async open() {
      log.push("open");
      if (!(await (answers.length > 1 ? answers.shift() : answers[0]))) return null;
      const { promise, resolve } = Promise.withResolvers<void>();
      state.crash = resolve;
      return {
        ended: promise,
        async end() {
          log.push("end");
          await state.ending?.();
          // Its own end is no reason to start again.
          resolve();
        },
      };
    },
    changed: () => state.numbers.push(screen.number()),
    waitUntil: () => {},
  });
  return Object.assign(state, { screen });
}

test("a screen starts once and comes back after a crash", async () => {
  const { screen, log, numbers } = setup(true);
  assert.deepEqual(await Promise.all([screen.ready(), screen.ready()]), [true, true]);
  assert.deepEqual([log, numbers], [["open"], [1]]);
});

test("no page loads a screen that is about to end", async () => {
  const { screen, numbers } = setup(true);
  await screen.ready();
  screen.retire();
  assert.equal(screen.number(), null);
  assert.equal(screen.failed(), false);
  await screen.renew();
  assert.deepEqual([screen.number(), numbers], [2, [1, null, 2]]);
});

test("a screen that keeps ending is given up until somebody asks for it", async () => {
  const state = setup(true);
  await state.screen.ready();
  for (let left = 5; left > 0; left -= 1) {
    assert.equal(state.screen.failed(), false);
    state.crash();
    // oxlint-disable-next-line no-await-in-loop -- One crash after another.
    await turn();
  }
  assert.deepEqual(state.numbers, [1, null, 2, null, 3, null, 4, null, 5, null]);
  assert.equal(state.screen.failed(), true);
  assert.equal(await state.screen.ready(), true);
  assert.equal(state.screen.number(), 6);
});

test("a takeover has all the restarts for itself", async () => {
  const state = setup(true);
  await state.screen.ready();
  for (let left = 8; left > 0; left -= 1) {
    state.crash();
    // oxlint-disable-next-line no-await-in-loop -- One crash after another.
    await turn();
    // oxlint-disable-next-line no-await-in-loop -- One crash after another.
    if (left === 5) await state.screen.ready();
  }
  assert.equal(state.screen.number(), 9);
});

test("a new screen waits for one that starts again by itself", async () => {
  const again = Promise.withResolvers<boolean>();
  const state = setup(true, again.promise, true);
  await state.screen.ready();
  state.crash();
  await turn();
  const renewed = state.screen.renew();
  again.resolve(true);
  await renewed;
  await state.screen.ready();
  // Whatever has started and not crashed has ended, except the last one.
  assert.deepEqual(state.log, ["open", "open", "end", "open"]);
});

test("a screen that does not start is no error", async () => {
  const { screen } = setup(false, Promise.reject(new Error("synthetic")), true);
  assert.deepEqual([await screen.ready(), screen.failed()], [false, true]);
  assert.equal(await screen.ready(), false);
  assert.equal(await screen.ready(), true);
});

test("a new screen starts only after the old one has ended", async () => {
  const state = setup(true);
  await state.screen.ready();
  await state.screen.renew();
  assert.deepEqual(state.log, ["open", "end", "open"]);
  assert.equal(await state.screen.ready(), true);
  assert.deepEqual(
    [state.log, state.numbers],
    [
      ["open", "end", "open"],
      [1, null, 2],
    ],
  );
  state.ending = () => Promise.reject(new Error("synthetic"));
  await assert.rejects(state.screen.renew());
  assert.equal(state.log.length, 4);
});

test("a stopped screen never starts again", async () => {
  const starts = Promise.withResolvers<boolean>();
  const state = setup(starts.promise);
  const ready = state.screen.ready();
  await turn();
  const stopping = state.screen.stop();
  starts.resolve(true);
  await Promise.all([ready, stopping]);
  assert.deepEqual(state.log, ["open", "end"]);
  assert.equal(await state.screen.ready(), false);
  assert.equal(state.log.length, 2);
});
