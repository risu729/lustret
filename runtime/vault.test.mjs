import assert from "node:assert/strict";
import { test } from "node:test";
import { answerVault, vaultLaunches } from "./vault.mjs";

const account = { userId: "user", keyGeneration: "generation", region: "eu" };
const scan = { op: "scan", previous: null };

function vault(changes = {}) {
  const calls = [];
  return {
    calls,
    session: async () => account,
    async request(...args) {
      calls.push(args);
      return { kind: "scan", scan: "one" };
    },
    async end(id) {
      calls.push(["end", id]);
      return true;
    },
    ...changes,
  };
}

test("only the current launch gets an answer, for the account of its start", async () => {
  const owner = vault();
  const launches = vaultLaunches(owner);
  assert.equal(await launches.ask(undefined, scan), null);
  const first = await launches.open();
  assert.deepEqual(await launches.ask(first, { op: "session" }), {
    connectionId: "primary",
    ...account,
  });
  assert.deepEqual(await launches.ask(first, scan), { kind: "scan", scan: "one" });
  const session = { launchId: first, userId: "user", keyGeneration: "generation" };
  assert.deepEqual(owner.calls, [[session, scan]]);

  const second = await launches.open();
  assert.deepEqual(owner.calls.at(-1), ["end", first]);
  assert.equal(await launches.ask(first, scan), null);
  assert(await launches.ask(second, scan));
  launches.close();
  assert.equal(await launches.ask(second, { op: "session" }), null);
  launches.close();
  assert.equal(owner.calls.length, 4);
});

test("an answer that arrives after the browser's end is dropped", async () => {
  const held = Promise.withResolvers();
  const launches = vaultLaunches(
    vault({ request: () => held.promise, end: () => Promise.reject(new Error("synthetic")) }),
  );
  const late = launches.ask(await launches.open(), scan);
  launches.close();
  held.resolve({ reply: "synthetic" });
  assert.equal(await late, null);
});

test("a launch without a usable vault gets no answer", async () => {
  const unusable = [async () => null, () => Promise.reject(new Error("synthetic"))];
  const answers = unusable.map(async (session) => {
    const launches = vaultLaunches(vault({ session }));
    return launches.ask(await launches.open(), { op: "session" });
  });
  assert.deepEqual(await Promise.all(answers), [null, null]);
});

const failing = () => Promise.reject(new Error("synthetic secret"));
const extension = "abcdefghijklmnop".repeat(2);
const origin = `chrome-extension://${extension}`;
function request(url, { method = "POST", body = '{"op":"session"}', ...headers } = {}) {
  const length = method === "POST" ? { "content-length": String(body.length) } : {};
  return new Request(url, {
    method,
    headers: { origin, ...length, ...headers },
    ...(method === "POST" ? { body } : {}),
  });
}

test("only the installed extension's own request is passed on", async () => {
  const url = "http://pateat.invalid/vault";
  const asked = [];
  const ask = async (body) => {
    asked.push(body);
    return body.op === "session" ? { answer: "synthetic" } : null;
  };
  const answer = (...args) => answerVault(request(...args), { extension, ask });
  const good = await answer(url);
  assert.equal(good.headers.get("cache-control"), "no-store");
  assert.deepEqual(await good.json(), { answer: "synthetic" });
  assert.deepEqual(asked, [{ op: "session" }]);

  const refused = await Promise.all([
    answer(url, { method: "GET" }),
    answer(`${url}?a`),
    answer("https://pateat.invalid/vault"),
    answer("http://other.invalid/vault"),
    answer(url, { origin: "" }),
    answer(url, { origin: "null" }),
    answer(url, { origin: "https://site.example.test" }),
    answer(url, { origin: `chrome-extension://${"b".repeat(32)}` }),
    answer(url, { "content-length": "" }),
    answer(url, { "content-length": "1048577" }),
    answer(url, { body: "{" }),
  ]);
  assert.deepEqual(
    refused.map(({ status }) => status),
    refused.map(() => 403),
  );
  assert.equal(asked.length, 1);

  // A refusal and a failure look the same from the guest.
  const last = await Promise.all([
    answer(url, { body: '{"op":"other"}' }),
    answerVault(request(url), { extension, ask: failing }),
  ]);
  assert.deepEqual(
    await Promise.all(last.map(async (reply) => [reply.status, await reply.text()])),
    [
      [403, ""],
      [403, ""],
    ],
  );
});
