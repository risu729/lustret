import assert from "node:assert/strict";
import { test } from "vitest";
import { askedOf, loginEnd, pathOf } from "./owner-requests.ts";

const task = "/task/00000000-0000-4000-8000-000000000001";
const hand = "00000000-0000-4000-8000-000000000002";

test("only a page that acts has a hand", () => {
  assert.deepEqual(pathOf(`${task}/live`), { kind: "live", hand: null });
  assert.deepEqual(pathOf(`${task}/live/${hand}`), { kind: "live", hand });
  assert.deepEqual(pathOf(`${task}/act/${hand}/a/b`), { kind: "desk", hand, path: "/a/b" });
  // This is a file whose folder has the form of a hand.
  const look = { kind: "desk", hand: null, path: `/${hand}/a` };
  assert.deepEqual(pathOf(`${task}/look/${hand}/a`), look);
});

test("no other path of a task asks for anything", () => {
  for (const path of ["", "/", "/look", "/act/", `/act/${hand}`, "/act/a/b", "/live/a", "/other/"])
    assert.equal(pathOf(task + path), null, path);
  assert.equal(pathOf(`${task}/live/${hand}/a`), null);
  assert.equal(pathOf("/task/a/live"), null);
});

const end = (search: string) => loginEnd(new URL(`https://runtime.internal/live${search}`));

test("a login needs an end", () => {
  assert.equal(end("?until=1800000000000"), 1_800_000_000_000);
  // The end of a login can have a part of a second.
  assert.equal(end("?until=1800000000000.5"), 1_800_000_000_000.5);
  for (const search of ["", "?until=", "?until=soon", "?until=NaN", "?until=Infinity", "?until=-1"])
    assert.equal(end(search), null, search);
});

test("a message that is no request asks for nothing", () => {
  const nothing = { stop: null, statistics: null };
  for (const text of ["", "{", "null", "1", '"a"', "[]", '{"stop":{},"statistics":"1"}'])
    assert.deepEqual(askedOf(text), nothing, text);
  for (const statistics of [1440, -1440, 0.5])
    assert.deepEqual(askedOf(JSON.stringify({ statistics })), nothing);
  assert.deepEqual(askedOf('{"stop":"a"}'), { stop: "a", statistics: null });
  assert.deepEqual(askedOf('{"statistics":-540}'), { stop: null, statistics: -540 });
});
