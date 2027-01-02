import assert from "node:assert/strict";
import { test } from "vitest";
import { keepKnown, keepToken } from "./kept.ts";

test("a token serves every call for two minutes", async () => {
  let at = 0;
  let made = 0;
  const tokens = { getToken: async () => `token ${(made += 1)}` };
  const tokenOf = keepToken(() => at);
  assert.equal(await tokenOf(tokens), "token 1");
  at = 2 * 60_000 - 1;
  assert.equal(await tokenOf(tokens), "token 1");
  at += 1;
  assert.equal(await tokenOf(tokens), "token 2");
});

test("a failure is not kept", async () => {
  const tokenOf = keepToken();
  const broken = { getToken: () => Promise.reject(new Error("synthetic")) };
  await assert.rejects(tokenOf(broken), /synthetic/u);
  assert.equal(await tokenOf({ getToken: async () => "token" }), "token");
});

test("nobody is asked again about a name for five seconds after a yes", async () => {
  let at = 0;
  const asked: string[] = [];
  const isKnown = keepKnown(() => at);
  const ask = (name: string, answer: boolean) =>
    isKnown(name, async () => {
      asked.push(name);
      return answer;
    });
  assert.equal(await ask("a", false), false);
  assert.equal(await ask("a", true), true);
  assert.equal(await ask("a", false), true);
  assert.equal(await ask("b", false), false);
  at = 5000;
  assert.equal(await ask("a", false), false);
  assert.deepEqual(asked, ["a", "a", "b", "a"]);
});
