import assert from "node:assert/strict";
import { test } from "node:test";
import { answerVault, vaultLaunches } from "./vault.mjs";

const account = { userId: "user", keyGeneration: "generation", region: "eu" };
const scan = { op: "scan", previous: null };
const silent = () => assert.fail("nobody asked about accounts");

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
  const launches = vaultLaunches(owner, silent);
  assert.equal(await launches.ask(undefined, scan), null);
  assert.equal(await launches.ask(undefined, { op: "accounts" }), null);
  assert.equal(launches.current(undefined), false);
  const first = await launches.open();
  assert.deepEqual(await launches.ask(first, { op: "session" }), {
    connectionId: "primary",
    ...account,
    server: undefined,
  });
  assert.deepEqual(await launches.ask(first, scan), { kind: "scan", scan: "one" });
  const session = { launchId: first, userId: "user", keyGeneration: "generation" };
  assert.deepEqual(owner.calls, [[session, scan]]);

  const second = await launches.open();
  assert.deepEqual(owner.calls.at(-1), ["end", first]);
  assert.equal(await launches.ask(first, scan), null);
  assert.deepEqual([first, second].map(launches.current), [false, true]);
  assert(await launches.ask(second, scan));
  launches.close();
  assert.equal(launches.current(second), false);
  assert.equal(await launches.ask(second, { op: "session" }), null);
  launches.close();
  assert.equal(owner.calls.length, 4);
});

test("Pateat learns the cloud region or the Vaultwarden server of the account", async () => {
  const pinned = { userId: "user", keyGeneration: "generation" };
  const check = async (place) => {
    const launches = vaultLaunches(
      vault({ session: async () => ({ ...pinned, ...place }) }),
      silent,
    );
    const id = await launches.open();
    const body = JSON.stringify({ op: "session" });
    const response = await answerVault(
      new Request("http://pateat.invalid/vault", {
        method: "POST",
        headers: { origin: "chrome-extension://synthetic", "content-length": body.length },
        body,
      }),
      { extension: "synthetic", ask: (message) => launches.ask(id, message) },
    );
    assert.deepEqual(await response.json(), { connectionId: "primary", ...pinned, ...place });
  };
  await check({ region: "eu" });
  await check({ server: "https://vaultwarden.example.test" });
});

test("an answer that arrives after the browser's end is dropped", async () => {
  const held = Promise.withResolvers();
  const launches = vaultLaunches(
    vault({ request: () => held.promise, end: () => Promise.reject(new Error("synthetic")) }),
    silent,
  );
  const late = launches.ask(await launches.open(), scan);
  launches.close();
  held.resolve({ kind: "scan", scan: "one" });
  assert.equal(await late, null);
});

test("questions about the account never reach the vault", async () => {
  // Also without a usable vault.
  for (const session of [async () => account, async () => null]) {
    const owner = vault({ session });
    const launches = vaultLaunches(owner, ({ op }) => ({ op }));
    // oxlint-disable-next-line no-await-in-loop -- One launch after the other is simpler to read.
    const first = await launches.open();
    const questions = [{ op: "accounts" }, { op: "notice" }];
    // oxlint-disable-next-line no-await-in-loop -- As above.
    const replies = await Promise.all(questions.map((body) => launches.ask(first, body)));
    assert.deepEqual(replies, questions);
    launches.close();
    // oxlint-disable-next-line no-await-in-loop -- As above.
    assert.equal(await launches.ask(first, questions[0]), null);
    assert.deepEqual(owner.calls, [["end", first]]);
  }
});

test("a scan that opens after the browser's end is closed as well", async () => {
  const held = Promise.withResolvers();
  const owner = vault({ request: () => held.promise });
  const launches = vaultLaunches(owner, silent);
  const launch = await launches.open();
  const late = launches.ask(launch, scan);
  launches.close();
  held.resolve({ kind: "scan", scan: "one" });
  await late;
  assert.deepEqual(owner.calls, [
    ["end", launch],
    ["end", launch],
  ]);
});

test("a launch without a usable vault starts and gets no answer", async () => {
  const unusable = [
    vault({ session: async () => null }),
    vault({ session: () => Promise.reject(new Error("synthetic")) }),
    vault({ session: () => new Promise(() => {}) }),
    undefined,
  ];
  const reasons = [];
  const answers = unusable.map(async (owner, index) => {
    const log = (message, { reason }) => {
      reasons[index] = `${message}: ${reason}`;
    };
    const launches = vaultLaunches(owner, silent, { wait: 10, log });
    const launch = await launches.open();
    // Settings and recipes work without the vault.
    assert(launches.current(launch));
    const answer = await launches.ask(launch, { op: "session" });
    launches.close();
    return answer;
  });
  assert.deepEqual(await Promise.all(answers), [null, null, null, null]);
  assert.deepEqual(
    reasons,
    ["none", "Error", "late", "TypeError"].map((reason) => `vault not opened: ${reason}`),
  );
});

const failing = () => Promise.reject(new Error("synthetic secret"));
const extension = "abcdefghijklmnop".repeat(2);
const origin = `chrome-extension://${extension}`;
function request(url, { method = "POST", body = '{"op":"session"}', ...headers } = {}) {
  const length = method !== "GET" ? { "content-length": String(body.length) } : {};
  return new Request(url, {
    method,
    headers: { origin, ...length, ...headers },
    ...(method === "GET" ? {} : { body }),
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
  const full = '{"op":"session"}'.padEnd(1024 * 1024);
  assert.equal((await answer(url, { body: full })).status, 200);

  const refused = await Promise.all([
    answer(url, { method: "GET", "content-length": "1" }),
    answer(url, { method: "PUT" }),
    answer(`${url}?a`),
    answer("https://pateat.invalid/vault"),
    answer("http://other.invalid/vault"),
    answer(url, { origin: "" }),
    answer(url, { origin: "null" }),
    answer(url, { origin: "https://site.example.test" }),
    answer(url, { origin: `chrome-extension://${"b".repeat(32)}` }),
    answer(url, { "content-length": "" }),
    answer(url, { "content-length": "1048577" }),
    answer(url, { "content-length": "many" }),
    answer(url, { body: "{" }),
  ]);
  assert.deepEqual(
    refused.map(({ status }) => status),
    refused.map(() => 403),
  );
  assert.equal(asked.length, 2);
  assert(refused.every(({ headers }) => headers.get("cache-control") === "no-store"));

  const lines = [];
  const log = (...line) => lines.push(line);
  // A refusal and a failure look the same from the guest.
  const last = await Promise.all([
    answer(url, { body: '{"op":"other"}' }),
    answerVault(request(url), { extension, ask: failing, log }),
  ]);
  assert.deepEqual(lines, [["vault request failed", { reason: "Error", error: true }]]);
  assert.deepEqual(
    await Promise.all(last.map(async (reply) => [reply.status, await reply.text()])),
    [
      [403, ""],
      [403, ""],
    ],
  );
});
