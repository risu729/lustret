import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { containerGuest } from "./container.mjs";

const image = "registry.example/browser@sha256:synthetic";
const fresh = { kind: "fresh" };
const lost = { name: "Error", message: "Lost container" };

// A synthetic Container whose supervisor reports started at once. running and
// monitor follow Cloudflare's reference.
function setup({ prepare = async () => {}, destroy } = {}) {
  const calls = [];
  const lease = new AbortController();
  let exited;
  const container = {
    running: false,
    start(options) {
      if (container.running) throw new Error("already running");
      container.running = true;
      exited = Promise.withResolvers();
      calls.push(["start", options]);
    },
    monitor: () => exited.promise,
    async exec(argv, { signal }) {
      signal.throwIfAborted();
      calls.push(["exec", argv.at(-1)]);
      const output = new ReadableStream({
        start: (controller) => controller.enqueue(new TextEncoder().encode("started\n")),
      });
      return { exitCode: new Promise(() => {}), stdout: output, stdin: new WritableStream() };
    },
    async snapshotContainer() {
      calls.push(["snapshot"]);
      return { id: "copy", size: 1 };
    },
    async destroy() {
      calls.push(["destroy"]);
      if (destroy) return destroy();
      container.running = false;
      exited.resolve();
    },
  };
  const guest = containerGuest({
    container,
    image,
    instance: "standard-1",
    async prepare(given) {
      calls.push(["prepare", given.container === container]);
      await prepare(given);
    },
  });
  return {
    calls,
    container,
    guest,
    lease,
    names: () => calls.map(([name, detail]) => (name === "exec" ? detail : name)),
    start: (launch = fresh) => guest.start({ launch, lease: lease.signal, waitUntil() {} }),
    crash(error) {
      container.running = false;
      exited.reject(error);
    },
  };
}

async function settled(promise) {
  return Promise.race([promise.then(() => true), turn(undefined).then(() => false)]);
}

test("a new container starts closed and is prepared before Chrome", async () => {
  const { calls, guest, names, start } = setup();
  await start();
  assert.deepEqual(names(), ["start", "prepare", "supervisor"]);
  assert.deepEqual(calls[0][1], {
    image,
    instance: "standard-1",
    entrypoint: ["/usr/bin/sleep", "infinity"],
    enableInternet: false,
  });
  assert.equal(await guest.snapshot(), "copy");
});

test("a restore names the copy and no image", async () => {
  const { calls, start } = setup();
  await start({ kind: "restore", snapshot: "copy" });
  const { image: named, containerSnapshot } = calls[0][1];
  assert.deepEqual([named, containerSnapshot], [undefined, { id: "copy" }]);
});

const endings = {
  "a crash": ({ crash }) => crash(new Error("synthetic")),
  "a lost lease": ({ lease }) => lease.abort(),
  "a stop": ({ guest }) => guest.stop(),
};

for (const [what, end] of Object.entries(endings)) {
  test(`${what} ends the browser`, async () => {
    const fixture = setup();
    const { ended } = await fixture.start();
    assert.equal(await settled(ended), false);
    end(fixture);
    await ended;
  });

  test(`${what} during the preparation ends the start`, async () => {
    let given;
    const prepare = ({ signal }) => {
      given = signal;
      return new Promise(() => {});
    };
    const fixture = setup({ prepare });
    const starting = fixture.start();
    await turn();
    end(fixture);
    await assert.rejects(starting, lost);
    assert(given.aborted && !fixture.names().includes("supervisor"));
  });
}

test("a failed preparation never starts Chrome", async () => {
  const { names, start } = setup({
    prepare: async () => {
      throw new Error("synthetic");
    },
  });
  await assert.rejects(start(), { message: "synthetic" });
  assert.deepEqual(names(), ["start", "prepare"]);
});

test("a lost lease or a container that still runs starts nothing", async () => {
  const late = setup();
  late.lease.abort();
  await assert.rejects(late.start());
  assert.deepEqual(late.calls, []);
  const taken = setup();
  taken.container.running = true;
  await assert.rejects(taken.start(), /already running/u);
  assert.deepEqual(taken.calls, []);
});

test("a stop is confirmed only when the container has ended", async () => {
  const idle = setup();
  await idle.guest.stop();
  assert.deepEqual(idle.calls, []);
  const running = setup();
  await running.start();
  await running.guest.stop();
  assert.equal(running.container.running, false);
  const stuck = setup({ destroy: async () => {} });
  await stuck.start();
  await assert.rejects(stuck.guest.stop(), /Unconfirmed guest shutdown/u);
});
