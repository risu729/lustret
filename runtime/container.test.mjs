import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { containerGuest } from "./container.mjs";

const digest = `sha256:${"a".repeat(64)}`;
const image = `registry.example/browser@${digest}`;
const copy = `copy ${digest}`;
const fixed = {
  instance: "standard-1",
  entrypoint: ["/usr/bin/sleep", "infinity"],
  enableInternet: false,
};
const fresh = { kind: "fresh" };
const lost = { name: "Error", message: "Lost container" };

// A process that has ended already.
const quick = (code, text = "") => ({ exitCode: code, stdout: new Response(text).body });

// What the guest does with the files of the task. report prints the complete
// ones. The mount ends once it is unmounted.
function filesystem({ report = () => "", unmount = 0 }) {
  const steps = [];
  const recorded = [];
  const mounted = Promise.withResolvers();
  return {
    steps,
    recorded,
    record: async (files) => recorded.push(files),
    exec(argv) {
      if (argv.includes("/usr/local/bin/tigrisfs")) {
        steps.push("mount");
        return { exitCode: mounted.promise };
      }
      if (argv[0] === "/usr/bin/umount") {
        steps.push("unmount");
        mounted.resolve(0);
        return quick(unmount);
      }
      if (argv.at(-1) !== "files") return null;
      steps.push("report");
      const text = report();
      return quick(text === null ? 1 : 0, text ?? "");
    },
  };
}

// A synthetic Container whose supervisor reports started at once. running and
// monitor follow Cloudflare's reference.
function setup({ prepare = async () => {}, destroy, ...faults } = {}) {
  const files = filesystem(faults);
  const calls = [];
  const signals = [];
  const outputs = [];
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
      const process = files.exec(argv);
      if (process) return process;
      calls.push(["exec", argv.at(-1)]);
      signals.push(signal);
      const output = new ReadableStream({
        start(controller) {
          outputs.push(controller);
          if (argv.at(-1) === "supervisor")
            controller.enqueue(new TextEncoder().encode("started\n"));
        },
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
    record: files.record,
  });
  return {
    calls,
    container,
    files,
    guest,
    lease,
    outputs,
    signals,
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
  assert.deepEqual(calls[0][1], { image, ...fixed });
  assert.equal(await guest.snapshot(), copy);
});

test("the files are mounted before Chrome and gone before a copy", async () => {
  let text = "";
  const { calls, files, guest, start } = setup({ report: () => text });
  const browser = await start();
  assert.deepEqual(files.steps, ["mount", "report"]);
  text = '{"name":"a b.txt","bytes":3}\n{"name":"c","bytes":0}\n';
  await browser.report();
  // A report that fails changes nothing and hides no outcome.
  text = null;
  await browser.report();
  assert.deepEqual(files.recorded, [
    [],
    [
      { name: "a b.txt", bytes: 3 },
      { name: "c", bytes: 0 },
    ],
  ]);
  files.steps.length = 0;
  // Logins are still saved if the last files are not confirmed.
  assert.equal(await guest.snapshot(), copy);
  assert.deepEqual(files.steps, ["report", "unmount"]);
  assert.deepEqual(calls.at(-1), ["snapshot"]);
});

test("Chrome does not start without the mount", async () => {
  const { names, start } = setup({ report: () => null });
  await assert.rejects(start(), /Unavailable files/u);
  assert.deepEqual(names(), ["start", "prepare"]);
});

test("a disk with the mount still on it is not copied", async () => {
  const { guest, names, start } = setup({ unmount: 32 });
  await start();
  await assert.rejects(guest.snapshot(), /Unavailable files/u);
  assert(!names().includes("snapshot"));
});

test("a site reset asks the supervisor and then lists the tabs", async () => {
  const { container, outputs, start } = setup();
  const { exec } = container;
  const answers = {
    supervisor: (line) => line.replace(/^clear (\S+) example\.com\n$/u, "cleared $1\n"),
    browse(line) {
      const tabs = [{ tab: 4, title: "Other", busy: false }];
      const result = { resultType: "complete", content: [], structuredContent: { tabs } };
      return `${JSON.stringify({ jsonrpc: "2.0", id: JSON.parse(line).id, result })}\n`;
    },
  };
  const written = [];
  container.exec = async (argv, options) => {
    const role = argv.at(-1);
    const process = await exec(argv, options);
    const output = outputs.at(-1);
    const stdin = new WritableStream({
      write(chunk) {
        const line = new TextDecoder().decode(chunk);
        written.push(role);
        output.enqueue(new TextEncoder().encode(answers[role](line)));
      },
    });
    return { ...process, stdin };
  };
  const browser = await start();
  assert.deepEqual(await browser.clear("example.com"), {
    cleared: true,
    tabs: [{ id: 4, title: "Other", busy: false }],
  });
  assert.deepEqual(written, ["supervisor", "browse"]);
});

test("a restore names the copy and no image", async () => {
  const { calls, start } = setup();
  await start({ kind: "restore", snapshot: copy });
  assert.deepEqual(calls[0][1], { containerSnapshot: { id: "copy" }, ...fixed });
});

test("a copy from another image starts nothing", async () => {
  const { calls, start } = setup();
  const snapshot = copy.replaceAll("a", "b");
  await assert.rejects(start({ kind: "restore", snapshot }), /Outdated copy/u);
  assert.deepEqual(calls, []);
});

const endings = {
  "a crash": ({ crash }) => crash(new Error("synthetic")),
  "a lost lease": ({ lease }) => lease.abort(),
  "a stop": ({ guest }) => guest.stop(),
};

for (const [what, end] of Object.entries(endings)) {
  test(`${what} ends the browser`, { timeout: 5000 }, async () => {
    const fixture = setup();
    const { ended, run } = await fixture.start();
    const script = assert.rejects(run({ script: "1", tab: 1 }, new AbortController().signal));
    assert.equal(await settled(ended), false);
    assert(fixture.signals.every((signal) => !signal.aborted));
    end(fixture);
    await ended;
    assert.deepEqual(
      fixture.signals.map((signal) => signal.aborted),
      [true, true],
    );
    fixture.outputs.at(-1).close();
    await script;
  });

  test(`${what} during the preparation ends the start`, { timeout: 5000 }, async () => {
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
