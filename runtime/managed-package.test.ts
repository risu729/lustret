import assert from "node:assert/strict";
import { setImmediate as turn } from "node:timers/promises";
import { test, vi } from "vitest";
import { openSupervisor } from "./guest.ts";
import { prepareManaged } from "./managed-package.ts";
import { streamOf } from "./test-streams.ts";

type Options = Parameters<typeof prepareManaged>[0];

const commandFor = (user) => [
  "/usr/bin/setpriv",
  `--reuid=${user}`,
  `--regid=${user}`,
  "--clear-groups",
  "--bounding-set=-all",
  "--inh-caps=-all",
  "--ambient-caps=-all",
  "--no-new-privs",
  "--",
  "/opt/lustret/role",
];
const prefix = commandFor(10002);

const bytes = Uint8Array.of(7, 0, 128, 255);
const release = Object.freeze({
  version: "1.2.3",
  id: "abcdefghijklmnop".repeat(2),
  sha256: "a".repeat(64),
  size: bytes.length,
});
const denied = { name: "Error", message: "Unavailable managed package" };
const fail = () => {
  throw new Error("synthetic internal detail");
};
const checkAll = (inputs, check) => Promise.all(inputs.map(check));
const asset = (body: BodyInit = bytes) =>
  new Response(body, { headers: { "Content-Length": "4" } });
const stalled = (cancel) => new Response(new ReadableStream({ cancel }));

// The guest owns digest and file verification. Simulate only exec and the asset binding.
interface Fixture {
  status?: number | Promise<number>;
  exit?: number | Promise<number>;
  fetch?: () => unknown;
  sink?: UnderlyingSink;
  launch?: Promise<unknown>;
}
function fixture({ status = 3, exit = 0, fetch = asset, sink = {}, launch }: Fixture = {}) {
  const lease = new AbortController();
  const commands = [];
  const requests = [];
  const received = [];
  const stdin = new WritableStream({
    write(chunk) {
      received.push(...chunk);
    },
    close() {
      received.push("eof");
    },
    abort() {
      received.push("abort");
    },
    ...sink,
  });
  const container = {
    async exec(argv, options) {
      commands.push({ argv, options });
      if (argv[prefix.length + 1] === "check") return { exitCode: Promise.resolve(status) };
      if (launch) await launch;
      return { stdin, exitCode: Promise.resolve(exit) };
    },
  };
  const assets = {
    fetch(request) {
      requests.push(request);
      return fetch();
    },
  };
  const given = { release, assets, container, signal: lease.signal } as unknown as Options;
  const run = (input: Partial<Options> = {}) => prepareManaged({ ...given, ...input });
  return { run, lease, commands, requests, received, stdin };
}

test("the supervisor has one fixed role, two control pipes and no dynamic arguments", async () => {
  const calls = [];
  const container = {
    async exec(...call) {
      calls.push(call);
      return 1;
    },
  } as unknown as Options["container"];
  const lease = new AbortController();
  const { signal } = lease;
  assert.equal(await openSupervisor(container, signal), 1);
  lease.abort();
  assert.throws(() => openSupervisor(container, signal), { name: "AbortError" });
  assert.deepEqual(calls, [
    [
      [...commandFor(10001), "supervisor"],
      { user: "0:0", cwd: "/", signal, stdin: "pipe", stdout: "pipe", stderr: "ignore" },
    ],
  ]);
});

test("a local match checks the pinned receipt without fetching or installing", async () => {
  const f = fixture({ status: 0 });
  await f.run();
  assert.equal(f.commands.length, 1);
  assert.equal(f.commands[0].argv[prefix.length + 1], "check");
  assert.equal(f.requests.length, 0);
});

test("only a missing package uses the fixed asset and guest commands", async () => {
  const f = fixture();
  await f.run();
  assert.equal(f.requests.length, 1);
  const [request] = f.requests;
  assert.equal(request.url, "https://assets.invalid/pateat-managed.crx");
  assert.equal(request.method, "GET");
  assert.equal(request.redirect, "manual");
  assert.equal(request.headers.get("accept-encoding"), "identity");
  const { version, id, sha256 } = release;
  const { signal } = f.commands[0].options;
  assert.ok(signal instanceof AbortSignal);
  const options = { user: "0:0", cwd: "/", signal, stdout: "ignore", stderr: "ignore" };
  const argv = (mode) => [...prefix, "pateat", mode, version, id, sha256, "4"];
  assert.deepEqual(f.commands, [
    { argv: argv("check"), options },
    { argv: argv("install"), options: { ...options, stdin: "pipe" } },
  ]);
  assert.deepEqual(f.received, [...bytes, "eof"]);
});

test("an invalid receipt or an expired lease cannot start the guest helper", async () => {
  const f = fixture();
  await checkAll(
    [
      { version: "01.2.3" },
      { version: "65536.0.1" },
      { version: "0.0.0" },
      { id: "../package" },
      { sha256: "X".repeat(64) },
      { size: "4" },
      { size: 0 },
      { size: 4.5 },
      { size: 25 * 1024 * 1024 + 1 },
    ],
    (patch) => assert.rejects(f.run({ release: { ...release, ...patch } }), denied),
  );
  f.lease.abort();
  await assert.rejects(f.run(), denied);
  assert.deepEqual(f.commands, []);
  assert.deepEqual(f.requests, []);
});

test("a failed or unexpected local check never falls back to installing", async () => {
  await checkAll([1, -1, null, "3", Promise.reject(new Error("probe"))], async (status) => {
    const f = fixture({ status });
    await assert.rejects(f.run(), denied);
    assert.equal(f.commands.length, 1);
    assert.equal(f.requests.length, 0);
  });
});

test("unusable responses are rejected before starting the installer", async () => {
  await checkAll(
    [
      fail,
      () => new Response(null),
      () => new Response(bytes, { status: 206 }),
      () => Object.defineProperty(asset(), "redirected", { value: true }),
      ...[
        { "Content-Range": "bytes 0-3/4" },
        { "Content-Encoding": "gzip" },
        { "Content-Length": "3" },
        { "Content-Length": "5" },
        { "Content-Length": "04" },
      ].map((headers) => () => new Response(bytes, { headers })),
    ],
    async (fetch) => {
      const f = fixture({ fetch });
      await assert.rejects(f.run(), denied);
      assert.equal(f.commands.length, 1);
      assert.deepEqual(f.received, []);
    },
  );
});

test("a headerless body may span chunks, but even an exact prefix needs EOF", async () => {
  let source;
  const body = new ReadableStream({
    start(controller) {
      source = controller;
    },
  });
  const f = fixture({ fetch: () => new Response(body) });
  const running = f.run();
  source.enqueue(bytes.subarray(0, 1));
  source.enqueue(bytes.subarray(1));
  await turn();
  assert.deepEqual(f.received, [...bytes]);
  source.close();
  await running;
  assert.deepEqual(f.received, [...bytes, "eof"]);
});

test("short, oversized, trailing and non-byte chunks never get a successful EOF", async () => {
  await checkAll(
    [
      [[], []],
      [[bytes.subarray(1)], [...bytes.subarray(1)]],
      [[new Uint8Array(5)], []],
      [[bytes, Uint8Array.of(1)], [...bytes]],
      [["text"], []],
    ],
    async ([parts, sent]) => {
      const f = fixture({ fetch: () => asset(streamOf(parts)) });
      await assert.rejects(f.run(), denied);
      assert.deepEqual(f.received, [...sent, "abort"]);
      assert.ok(f.commands[1].options.signal.aborted);
    },
  );
});

test("source, stdin and guest failures all reject without retrying", async () => {
  await checkAll(
    [
      { fetch: () => new Response(new ReadableStream({ pull: fail })) },
      { sink: { write: fail } },
      { sink: { close: fail } },
      { exit: 1 },
    ],
    async (options) => {
      const f = fixture(options);
      await assert.rejects(f.run(), denied);
      assert.equal(f.commands.length, 2);
      assert.ok(f.commands[1].options.signal.aborted);
    },
  );
});

test("a stalled response is cancelled on lease loss or a failed installer", async () => {
  await checkAll(["lease", "guest"], async (reason) => {
    const cancelled = vi.fn();
    const f = fixture({ fetch: () => stalled(cancelled), exit: reason === "guest" ? 1 : 0 });
    const rejected = assert.rejects(f.run(), denied);
    if (reason === "lease") {
      await turn();
      assert.equal(f.stdin.locked, true);
      f.lease.abort();
    }
    await rejected;
    await turn();
    assert.equal(cancelled.mock.calls.length, 1);
    assert.deepEqual(f.received, ["abort"]);
    assert.equal(f.stdin.locked, false);
  });
});

test("a final write that finishes after cancellation cannot send a successful EOF", async () => {
  const write = Promise.withResolvers<void>();
  const f = fixture({ sink: { write: () => write.promise } });
  const running = f.run();
  await turn();
  assert.equal(f.stdin.locked, true);
  f.lease.abort();
  await assert.rejects(running, denied);
  write.resolve();
  await turn();
  assert.deepEqual(f.received, ["abort"]);
  assert.equal(f.stdin.locked, false);
});

test("a transfer failure interrupts the guest without waiting for its exit", async () => {
  const late = Promise.withResolvers<void>();
  const f = fixture({ sink: { write: fail }, exit: late.promise as Promise<never> });
  await assert.rejects(f.run(), denied);
  assert.ok(f.commands[1].options.signal.aborted);
  late.reject(new Error("late guest failure"));
  await turn();
});

for (const stage of ["exit", "close"]) {
  test(`a successful launch waits for the pending ${stage}`, async () => {
    const gate = Promise.withResolvers<any>();
    const f = fixture(
      stage === "exit" ? { exit: gate.promise } : { sink: { close: () => gate.promise } },
    );
    const running = f.run();
    assert.equal(await Promise.race([running, turn("pending")]), "pending");
    assert.deepEqual(f.received, stage === "exit" ? [...bytes, "eof"] : [...bytes]);
    gate.resolve(0);
    await running;
    assert.equal(f.stdin.locked, false);
  });
}

for (const stage of ["status", "fetch", "launch", "exit"]) {
  test(`lease loss during ${stage} rejects before a late success`, async () => {
    const gate = Promise.withResolvers<any>();
    const cancelled = vi.fn();
    const f = fixture(
      stage === "fetch" ? { fetch: () => gate.promise } : { [stage]: gate.promise },
    );
    const running = f.run();
    await turn();
    f.lease.abort(new DOMException("deadline", "TimeoutError"));
    await assert.rejects(running, denied);
    assert.ok(f.commands.every(({ options }) => options.signal.aborted));
    if (stage !== "status") assert.ok(f.requests[0].signal.aborted);
    if (stage === "fetch") gate.resolve(stalled(cancelled));
    else gate.resolve(stage === "status" ? 3 : 0);
    await turn();
    if (stage === "status") assert.equal(f.requests.length, 0);
    if (stage === "fetch") assert.equal(cancelled.mock.calls.length, 1);
    if (stage === "fetch" || stage === "status") assert.equal(f.commands.length, 1);
    if (stage === "launch") assert.deepEqual(f.received, ["abort"]);
  });
}
