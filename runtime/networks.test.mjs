import assert from "node:assert/strict";
import { test } from "node:test";
import { networkBindings, networksOf, routeOf } from "./networks.mjs";

const one = "10000000-0000-4000-8000-000000000001";
const two = "20000000-0000-4000-8000-000000000002";
const bind = (id) => `bound ${id}`;

test("a release offers the networks that its setting lists", () => {
  for (const none of [undefined, "", " \n"]) assert.deepEqual(networkBindings(none, bind), {});
  const env = { NETWORK: "usual", OTHER: "x", ...networkBindings(`a=${one} b2=${two}\n`, bind) };
  assert.deepEqual(networksOf(env), ["default", "a", "b2"]);
  assert.deepEqual(
    ["default", "a", "b2", "gone"].map((name) => routeOf(env, name)),
    ["usual", `bound ${one}`, `bound ${two}`, undefined],
  );
});

test("a wrong setting stops the build without its value in the log", () => {
  for (const list of [
    "a",
    one,
    `a:${one}`,
    `a=${one},b=${two}`,
    `A=${one}`,
    `a-b=${one}`,
    `default=${one}`,
    `a=${one} a=${two}`,
    `a=${one}0`,
  ])
    assert.throws(() => networkBindings(list, bind), /^Error: NETWORKS must list [^0-9]+$/u, list);
});
