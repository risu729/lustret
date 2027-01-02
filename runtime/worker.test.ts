import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import { build } from "esbuild";
import { generateKeyPair } from "jose";
import { Miniflare } from "miniflare";
import { parseReply } from "../mcp/tools.ts";
import {
  ids,
  issue,
  type Local,
  OBJECTS_KEY,
  runtimeId,
  signer,
  signingKeys,
  tokens,
} from "./signer.fixture.ts";

const { outputFiles } = await build({
  entryPoints: [new URL("worker.fixture.ts", import.meta.url).pathname],
  bundle: true,
  write: false,
  format: "esm",
  conditions: ["workerd"],
  external: ["cloudflare:workers", "node:*"],
});
const script = outputFiles[0].text;

const audience = "lustret-runtime/owner-v1";
const otherAudience = "lustret-runtime/other-v1";
const props = { consumer: "lustret-mcp", scope: "owner-v1" };
const binding = (given) => ({
  type: "worker",
  worker: "runtime",
  exportName: "Runtime",
  props: given,
});

// log gets every line that the Worker writes. second is whether there is another
// network than the default one.
function serve(directory: string, log: (line: string) => void = () => {}, second = true) {
  return new Miniflare({
    cf: false,
    handleStructuredLogs: ({ message }) => log(message),
    resourcePersistencePath: directory,
    workers: [
      {
        config: {
          name: "runtime",
          compatibilityDate: "2026-12-17",
          compatibilityFlags: ["nodejs_compat"],
          manifest: {
            mainModule: "index.mjs",
            modules: { "index.mjs": { type: "esm", contents: script } },
          },
          exports: {
            Files: { type: "worker" },
            Network: { type: "worker" },
            Runtime: { type: "worker" },
            Task: { type: "durable-object", storage: "sqlite" },
            Browsers: { type: "durable-object", storage: "sqlite" },
            Transfers: { type: "durable-object", storage: "sqlite" },
          },
          env: {
            ...Object.fromEntries(
              Object.entries(ids).map(([name, value]) => [name, { type: "text", value }]),
            ),
            OBJECTS_KEY: { type: "text", value: OBJECTS_KEY },
            TOKEN: tokens(audience, ids.MCP_WORKER_ID),
            OWNER: binding(props),
            OTHER: binding({ ...props, consumer: "other" }),
            WIDER: binding({ ...props, scope: "other" }),
            UNKNOWN: binding({}),
            // Nothing connects through it here.
            ...(second && { NETWORK_second: { type: "text", value: "synthetic" } }),
          },
        },
        dev: {
          outboundService: {
            type: "fetcher",
            handler: (request) => signingKeys(request) ?? assert.fail(request.url),
          },
        },
      } as unknown as Local,
      signer,
    ],
  });
}

async function storage(t) {
  const directory = await mkdtemp(join(tmpdir(), "lustret-worker-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

const sendAs = (server, headers, ...message) =>
  server.dispatchFetch("http://local/", { method: "POST", headers, body: JSON.stringify(message) });
const send = (server, ...message) => sendAs(server, {}, ...message);
type Tool = Parameters<typeof parseReply>[0];
// Every reply must fit the contract with the public side.
async function call(server: Miniflare, name: Tool, args: object = {}): Promise<any> {
  const response = await send(server, "OWNER", name, args);
  return parseReply(name, await response.json());
}

const create = (server) => call(server, "open_session", { newProfile: "My shop" });

test("tasks share the kept profiles of one owner", { timeout: 60_000 }, async (t) => {
  const server = serve(await storage(t));
  t.onTestFinished(() => server.dispose());
  assert.deepEqual(await call(server, "list_profiles"), {
    networks: ["default", "second"],
    profiles: [],
  });
  const one = await create(server);
  const { profile } = one;
  const two = await call(server, "open_session", { profile });
  assert.notEqual(one.task, two.task);
  assert.equal(two.profile, profile);
  const execute = ({ task, next }, code) =>
    call(server, "execute", { task, operation: next, script: code });

  const ran = await execute(one, "first");
  assert.deepEqual([ran.operation.phase, ran.result.text], ["completed", "fresh first"]);
  const due = await (await send(server, "due", one.task)).json();
  assert(due > Date.now() && due <= Date.now() + 60_000);
  const { refused, use, freeAt } = await execute(two, "second");
  assert.deepEqual([refused, use], ["profile_in_use", "idle"]);
  const wait = Date.parse(freeAt) - Date.now();
  assert(wait > 2 * 60_000 && wait <= 3 * 60_000);
  // Another profile of the same name is another one.
  const { profile: other } = await create(server);
  const listed = (await call(server, "list_profiles")).profiles;
  assert.deepEqual(
    listed.map(({ lastUsed, ...rest }) => [rest, lastUsed !== null]),
    [
      [{ profile: other, name: "My shop", network: "default", busy: false }, false],
      [{ profile, name: "My shop", network: "default", busy: true }, true],
    ],
  );
  assert.deepEqual(await call(server, "close_session", { task: one.task }), { closed: true });
  assert.equal((await execute(two, "second")).result.text, "restore second");

  // Another task ID finds nothing of these two.
  assert.deepEqual(await call(server, "status", { task: crypto.randomUUID() }), {
    refused: "no_task",
  });
  assert.deepEqual(await call(server, "status", { task: one.task }), { refused: "no_task" });

  // A name is no ID, and only Lustret issues one.
  for (const [args, why] of [
    [{ profile: "My shop" }, "unknown_profile"],
    [{ profile: crypto.randomUUID() }, "unknown_profile"],
    [{ profile, newProfile: "My shop" }, "two_profiles"],
  ] as [object, string][])
    // oxlint-disable-next-line no-await-in-loop -- Three local requests.
    assert.deepEqual(await call(server, "open_session", args), { refused: why });
  assert.equal((await call(server, "list_profiles")).profiles.length, 2);
  assert.equal((await call(server, "open_session")).profile, undefined);
});

test("a task takes a network and its profile keeps it", { timeout: 60_000 }, async (t) => {
  const directory = await storage(t);
  const server = serve(directory);
  const open = (args) => call(server, "open_session", args);
  assert.equal((await open({})).network, "default");
  assert.equal((await open({ network: "second" })).network, "second");
  const { profile, network } = await open({ newProfile: "My shop", network: "second" });
  assert.equal(network, "second");
  assert.equal((await open({ profile })).network, "second");
  assert.equal((await open({ profile, network: "default" })).network, "default");
  assert.equal((await open({ profile })).network, "default");
  // A refused choice changes nothing.
  assert.deepEqual(await open({ profile, network: "third" }), { refused: "unknown_network" });
  assert.equal((await open({ profile })).network, "default");
  await open({ profile, network: "second" });
  await server.dispose();

  // A later release without that network does not quietly use another one.
  const later = serve(directory, undefined, false);
  t.onTestFinished(() => later.dispose());
  const { networks, profiles } = await call(later, "list_profiles");
  assert.deepEqual([networks, profiles[0].network], [["default"], "second"]);
  assert.deepEqual(await call(later, "open_session", { profile }), { refused: "unknown_network" });
  const chosen = await call(later, "open_session", { profile, network: "default" });
  assert.equal(chosen.network, "default");
});

test("the log follows a task and quotes nothing", { timeout: 60_000 }, async (t) => {
  let text = "";
  const server = serve(await storage(t), (line) => {
    text += `${line}\n`;
  });
  t.onTestFinished(() => server.dispose());
  const { task, next } = await create(server);
  await call(server, "execute", { task, operation: next, script: "secret script" });
  await call(server, "execute", { task, operation: next, script: "secret other" });
  await send(server, "container", "Files", { task, key: "secret key" });
  await call(server, "close_session", { task });
  for (const [message, ...more] of [
    ["tool called", "open_session"],
    ["browser started", "fresh"],
    ["operation ended", next, "completed"],
    ["tool called", "execute", "stale_operation"],
    ["browser saved"],
    ["tool called", "close_session"],
  ]) {
    const found = text
      .split(/(?=\{)/u)
      .some((line) => [message, task, ...more].every((part) => line.includes(part)));
    assert(found, `${message} ${more.join(" ")} in ${text}`);
  }
  assert.doesNotMatch(text, /secret|My shop|Synthetic|eyJ/u);
});

test(
  "a new instance ends a task whose browser it does not hold",
  { timeout: 60_000 },
  async (t) => {
    const directory = await storage(t);
    const first = serve(directory);
    const unused = await call(first, "open_session");
    const { task, next } = await create(first);
    await call(first, "execute", { task, operation: next, script: "1" });
    await first.dispose();
    const second = serve(directory);
    t.onTestFinished(() => second.dispose());
    assert.deepEqual(await call(second, "status", { task }), { refused: "no_task" });
    assert.equal((await call(second, "status", { task: unused.task })).next, unused.next);
    const held = async () => (await call(second, "list_profiles")).profiles[0].busy;
    assert.equal(await held(), true);
    await send(second, "alarm", task);
    assert.equal(await held(), false);
  },
);

test("a reset of the shared object strands no profile", { timeout: 60_000 }, async (t) => {
  const server = serve(await storage(t));
  t.onTestFinished(() => server.dispose());
  const { task, next } = await create(server);
  await call(server, "execute", { task, operation: next, script: "1" });
  await send(server, "reset");
  await send(server, "OWNER", "close_session", { task });
  await send(server, "alarm", task);
  const [{ busy }] = (await call(server, "list_profiles")).profiles;
  assert.equal(busy, false);
});

// A page of the owner, or its connection to Selkies, as the public side
// connects it.
async function visit(server, task, until, path = "/live") {
  const { webSocket } = await server.dispatchFetch(
    `http://local/OWNER${task && `/task/${task}`}${path}?until=${until}`,
    { headers: { Upgrade: "websocket" } },
  );
  const got = [];
  const waiting = [];
  webSocket.addEventListener("message", ({ data }) => {
    got.push(path === "/live" && data !== "pong" ? JSON.parse(data) : data);
    waiting.shift()?.();
  });
  const closed = new Promise((resolve) => {
    webSocket.addEventListener("close", ({ reason }) => resolve(reason));
  });
  webSocket.accept();
  async function next() {
    if (got.length === 0)
      await new Promise((resolve) => {
        waiting.push(resolve);
      });
    return got.shift();
  }
  // The next state that has all of this.
  async function reach(wanted) {
    const state = await next();
    const fits = Object.entries(wanted).every(([name, value]) => state[name] === value);
    return fits ? state : reach(wanted);
  }
  const type = (text) => webSocket.send(text);
  return { next, reach, closed, type, say: (message) => type(JSON.stringify(message)) };
}

test("the owner acts in a task over one connection", { timeout: 60_000 }, async (t) => {
  const server = serve(await storage(t));
  t.onTestFinished(() => server.dispose());
  const { task, next } = await create(server);
  const asked = await call(server, "execute", { task, operation: next, script: "ask" });
  assert.equal(asked.operation.personNeeded, true);
  const page = await visit(server, task, Date.now() + 60_000);
  const offered = await page.reach({ screen: 1 });
  assert.deepEqual(offered.request, { message: "Solve it" });
  page.say({ start: true });
  await page.reach({ control: "you" });
  assert.deepEqual(await call(server, "execute", { task, operation: asked.next, script: "1" }), {
    refused: "owner_in_control",
  });

  // A login that ends in the middle. Nothing that arrives later counts.
  const short = await visit(server, task, Date.now() + 500);
  assert.equal((await short.next()).control, "other");
  short.say({ start: true });
  await short.reach({ control: "you" });
  await page.reach({ control: "other" });
  assert.equal(await short.closed, "login");
  await page.reach({ control: "away" });

  page.say({ start: true });
  await page.reach({ control: "you" });
  page.say({ return: true });
  await page.reach({ control: null, browser: "running" });
  page.say({ stop: true });
  await page.reach({ browser: "stopped" });
  assert.equal((await call(server, "status", { task })).operation.id, asked.next);

  const late = await visit(server, crypto.randomUUID(), Date.now() + 50);
  assert.equal((await late.next()).over, true);
  assert.equal(await late.closed, "login");
});

test("the owner looks at any time and acts in a takeover only", { timeout: 60_000 }, async (t) => {
  const server = serve(await storage(t));
  t.onTestFinished(() => server.dispose());
  const { task, next } = await call(server, "open_session");
  const look = (path, headers = {}) =>
    server.dispatchFetch(`http://local/OWNER/task/${task}${path}?until=${Date.now() + 60_000}`, {
      headers,
    });
  assert.equal((await look("/look/")).status, 404);
  const page = await visit(server, task, Date.now() + 60_000);
  await call(server, "execute", { task, operation: next, script: "1" });
  await page.reach({ screen: 1 });
  assert.equal(await (await look("/look/a.js")).text(), "Screen /a.js");
  assert.equal((await look("/look/other", { Upgrade: "websocket" })).status, 400);
  const nobody = crypto.randomUUID();
  assert.equal((await look(`/act/${nobody}/`)).status, 404);
  const seen = await visit(server, task, Date.now() + 60_000, "/look/socket");
  seen.type("kd,97");
  seen.type("START_VIDEO");
  assert.equal(await seen.next(), "false START_VIDEO");

  page.say({ start: true });
  const { hand } = (await page.reach({ control: "you" })).hands;
  const own = `/act/${hand}/socket`;
  const screen = await visit(server, task, Date.now() + 60_000, own);
  assert.equal((await look(`/act/${nobody}/`)).status, 404);
  // Selkies would then get compressed messages.
  screen.type("_gz,1");
  screen.type("kd,97");
  assert.equal(await screen.next(), "true kd,97");
  // oxlint-disable-next-line no-await-in-loop -- Other states can come first.
  while (!(await page.next()).hands?.typed);
  const query = `path=${encodeURIComponent("a b&c")}&until=${Date.now() + 60_000}`;
  const moved = await server.dispatchFetch(
    `http://local/OWNER/task/${task}/act/${hand}/api/upload?${query}`,
    { method: "POST", headers: { "X-Upload-Path": "d%20e" }, body: "synthetic" },
  );
  assert.equal(await moved.text(), "POST /api/upload?path=a+b%26c d%20e synthetic");
  assert.equal((await look("/look/api/files/a")).status, 404);
  const short = await visit(server, task, Date.now() + 300, own);
  assert.equal(await short.closed, "");
  page.say({ return: true });
  await screen.closed;
  await page.reach({ screen: 2, working: false });
  assert.equal((await look(`/act/${hand}/`)).status, 404);
});

test("a page hears of every task until its login ends", { timeout: 60_000 }, async (t) => {
  const server = serve(await storage(t));
  t.onTestFinished(() => server.dispose());
  const list = (until) => visit(server, "", until, "/live");
  const page = await list(Date.now() + 60_000);
  assert.deepEqual(await page.next(), { browsers: 5, profiles: [], tasks: [], stopped: [] });
  page.type("ping");
  assert.equal(await page.next(), "pong");
  const { task, next, profile } = await create(server);
  await call(server, "execute", { task, operation: next, script: "ask" });
  const states = [];
  do {
    // oxlint-disable-next-line no-await-in-loop -- One state after another.
    states.push(await page.next());
  } while (states.at(-1).tasks[0]?.state !== "asking");
  const { profiles, tasks } = states.at(-1);
  assert.deepEqual(
    profiles.map(({ id, name, keptUntil }) => [id, name, keptUntil]),
    [[profile, "My shop", null]],
  );
  const [{ since, until, ...shown }] = tasks;
  assert.deepEqual(shown, { task, profile, state: "asking", running: true });
  assert(Date.now() - since < 60_000);
  // A browser that waits for a person stops after ten minutes.
  assert.equal(Math.round((until - since) / 60_000), 10);
  page.say({ statistics: -540 });
  const { statistics } = await page.next();
  assert.deepEqual([statistics.tasks, statistics.asked, statistics.uses[0][0]], [1, 1, profile]);
  const once = await server.dispatchFetch(`http://local/OWNER/live?until=${Date.now() + 60_000}`);
  assert.deepEqual(await once.json(), states.at(-1));
  // The first login ends alone.
  const short = await list(Date.now() + 300);
  assert.equal((await short.next()).tasks.length, 1);
  assert.equal(await short.closed, "login");
  page.say({ stop: crypto.randomUUID() });
  page.say({ stop: task });
  let left;
  do {
    // oxlint-disable-next-line no-await-in-loop -- One state after another.
    [left] = (await page.next()).tasks;
  } while (left.running);
  // The task goes on, and so does its request.
  assert.equal(left.state, "asking");
  await call(server, "close_session", { task });
  let all;
  // oxlint-disable-next-line no-await-in-loop -- One state after another.
  do all = await page.next();
  while (all.tasks.length > 0);
});

test("only the earlier public Worker's binding is served", { timeout: 60_000 }, async (t) => {
  const server = serve(await storage(t));
  t.onTestFinished(() => server.dispose());
  const replies = ["OTHER", "WIDER", "UNKNOWN"].map(async (name) =>
    (await send(server, name, "list_profiles", {})).text(),
  );
  assert.deepEqual(await Promise.all(replies), [
    "Unknown consumer",
    "Unknown consumer",
    "Unknown consumer",
  ]);
  const path = `task/${crypto.randomUUID()}?until=0`;
  const { webSocket } = await server.dispatchFetch(`http://local/OTHER/${path}`, {
    headers: { Upgrade: "websocket" },
  });
  assert.equal(webSocket, null);
});

// Each with the reason in the answer.
const refused: Record<string, [string, () => string | Promise<string>]> = {
  "another Worker": ["sub", () => issue(audience, "e".repeat(32))],
  "this Worker itself": ["sub", () => issue(audience, runtimeId)],
  "another audience": ["aud", () => issue(otherAudience, ids.MCP_WORKER_ID)],
  "a further audience": ["aud", () => issue([audience, otherAudience], ids.MCP_WORKER_ID)],
  "a preview": ["execution", () => issue(audience, ids.MCP_WORKER_ID, { execution: "preview" })],
  "an ended token": ["exp", () => issue(audience, ids.MCP_WORKER_ID, { exp: 1 })],
  "another key": [
    "ERR_JWS_SIGNATURE_VERIFICATION_FAILED",
    async () =>
      issue(audience, ids.MCP_WORKER_ID, { key: (await generateKeyPair("ES256")).privateKey }),
  ],
  "no JWT": ["ERR_JWS_INVALID", () => "synthetic"],
};
test("a token must name the earlier public Worker", { timeout: 60_000 }, async (t) => {
  const server = serve(await storage(t));
  t.onTestFinished(() => server.dispose());
  const as = async (token) => {
    const headers = { "lustret-caller-token": token };
    const reply = await (await sendAs(server, headers, "OWNER", "list_profiles", {})).text();
    const file = await server
      .dispatchFetch(`http://local/OWNER/${"a".repeat(64)}`, { headers })
      .catch(() => ({ status: 500 }));
    return [reply, file.status];
  };
  const listed = JSON.stringify({ networks: ["default", "second"], profiles: [] });
  assert.deepEqual(await as(await issue(audience, ids.MCP_WORKER_ID)), [listed, 404]);
  const answers = await Promise.all(
    Object.entries(refused).map(
      async ([name, [, make]]) => [name, await as(await make())] as const,
    ),
  );
  for (const [name, answer] of answers)
    assert.deepEqual(answer, [`Unknown caller (${refused[name][0]})`, 500], name);
  assert.deepEqual(await as("none"), ["Unknown caller (no token)", 500]);
});

test("the objects answer only their own Worker", { timeout: 60_000 }, async (t) => {
  const server = serve(await storage(t));
  t.onTestFinished(() => server.dispose());
  const ask = async (how, ...called) => {
    const reply = await send(server, "object", called, how);
    return [reply.status, await reply.text()];
  };
  const list = ["Browsers", "owner", "list"];
  assert.deepEqual(await ask("own", ...list), [200, '{"profiles":[]}']);
  const called = [
    list,
    ["Task", "synthetic", "open", null],
    ["Transfers", "owner", "find", "a".repeat(64)],
  ];
  // A token of the earlier public Worker does not open them either.
  const keys = [undefined, "", "d".repeat(64), `${OBJECTS_KEY}0`, OBJECTS_KEY.toUpperCase()];
  keys.push(await issue(audience, ids.MCP_WORKER_ID));
  const answers = called.flatMap((one) => keys.map((key) => ask(key, ...one)));
  for (const answer of await Promise.all(answers))
    assert.deepEqual(answer, [500, "Unknown caller (key)"]);
  assert.deepEqual(await ask("own", "Browsers", "owner", "constructor"), [
    500,
    "Unknown operation",
  ]);
  // No operation is a method that a binding reaches without the key.
  const methods = [list, ["Task", "synthetic", "guest"], ["Task", "synthetic", "endLoan"]];
  for (const [, text] of await Promise.all(methods.map((one) => ask("method", ...one))))
    assert.match(text, /does not implement/u);
  for (const kind of ["Browsers", "Task"])
    // oxlint-disable-next-line no-await-in-loop -- Two requests.
    assert.deepEqual(await ask("fetch", kind, "owner"), [500, "Unknown caller (key)"]);
});

test("only a running Container reaches its entry points", { timeout: 60_000 }, async (t) => {
  const server = serve(await storage(t));
  t.onTestFinished(() => server.dispose());
  const { task } = await call(server, "open_session");
  const chosen = [{}, { task }, { task, key: null }, { task, key: crypto.randomUUID() }];
  const answers = ["Files", "Network"].flatMap((name) =>
    chosen.map(async (given) => (await send(server, "container", name, given)).status),
  );
  assert.deepEqual(
    await Promise.all(answers),
    answers.map(() => 403),
  );
});
