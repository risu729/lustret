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

const unanswered = Symbol("unanswered");
// A process that has ended already.
const quick = (code, text = "") => ({ exitCode: code, stdout: new Response(text).body });

const named = (argv) => /^\/files\/(in|out)$/u.exec(argv.at(-1))[1];

// What the guest does with the files of the task. report prints the complete
// ones. A mount ends once it is unmounted.
function filesystem({ report = () => "", unmount = () => 0, look = () => 1, mount = () => true }) {
  const steps = [];
  const screens = [];
  const recorded = [];
  const mounted = {};
  const memory = Promise.withResolvers();
  return {
    steps,
    screens,
    recorded,
    record: async (files) => recorded.push(files),
    memory,
    exec(argv) {
      // It measures until its Container ends.
      if (argv.at(-1).includes("/proc/meminfo")) {
        const stdout = new ReadableStream({ start: memory.resolve });
        return { exitCode: new Promise(() => {}), stdout, stdin: new WritableStream() };
      }
      if (argv.includes("/usr/local/bin/tigrisfs")) {
        assert(argv.includes("--clear-groups"));
        const name = named(argv);
        assert.equal(argv.at(-2), `files:${name}`);
        steps.push(`mount ${name}`);
        mounted[name] = Promise.withResolvers();
        mounted[name].attached = mount(name);
        if (!mounted[name].attached) mounted[name].resolve(1);
        return { exitCode: mounted[name].promise };
      }
      if (argv[0] === "/usr/bin/stat") {
        const [, name] = /^\/files\/(in|out)\/\.[0-9a-f-]{36}$/u.exec(argv[1]);
        steps.push(`look ${name}`);
        return { exitCode: look(name) };
      }
      if (argv[0] === "/usr/bin/pkill") {
        steps.push("kill");
        for (const { resolve } of Object.values(mounted)) resolve(137);
        return quick(0);
      }
      if (argv.at(-1).includes("exec rm -rf")) return quick(0);
      if (argv[0] === "/usr/bin/umount") {
        steps.push(["unmount", ...argv.slice(1, -1), named(argv)].join(" "));
        const mounting = mounted[named(argv)];
        const code = mounting.attached ? unmount(argv) : 32;
        if (code === 0) mounting.resolve(0);
        mounting.attached &&= code !== 0;
        return quick(code);
      }
      if (argv[0] === "/usr/bin/grep") {
        const [, name] = /^ \/files\/(in|out) $/u.exec(argv[2]);
        return quick(mounted[name].attached ? 0 : 1);
      }
      if (argv.at(-1) !== "files") return null;
      steps.push("report");
      const text = report();
      // Not even an abort ends a process that waits for the storage.
      if (text === unanswered)
        return { exitCode: new Promise(() => {}), stdout: new ReadableStream() };
      if (text instanceof Promise)
        return {
          exitCode: text.then(() => 0),
          stdout: new ReadableStream({
            async start(output) {
              output.enqueue(new TextEncoder().encode(await text));
              output.close();
            },
          }),
        };
      return quick(text === null ? 1 : 0, text ?? "");
    },
  };
}

// A synthetic Container whose supervisor reports started at once. running and
// monitor follow Cloudflare's reference.
function setup({
  connect = async () => {},
  install = async () => {},
  begin = async () => {},
  destroy,
  lender = () => assert.fail("Nothing to move"),
  ...faults
} = {}) {
  const lines = [];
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
      if (argv.includes("desk")) {
        files.screens.push("open");
        const { promise, resolve } = Promise.withResolvers();
        const end = () => {
          files.screens.push("end");
          resolve(137);
        };
        signal.addEventListener("abort", end, { once: true });
        return { exitCode: promise, stdin: new WritableStream() };
      }
      calls.push(["exec", argv.at(-1)]);
      signals.push(signal);
      const output = new ReadableStream({
        start(controller) {
          outputs.push(controller);
          if (argv.at(-1) === "supervisor")
            controller.enqueue(new TextEncoder().encode("screen\n"));
        },
      });
      const stdin = new WritableStream({
        write(chunk) {
          if (new TextDecoder().decode(chunk) !== "open\n") return;
          files.screens.push("chrome");
          outputs.at(-1).enqueue(new TextEncoder().encode("started\n"));
        },
      });
      return { exitCode: new Promise(() => {}), stdout: output, stdin };
    },
    getTcpPort: () => ({ fetch: async () => new Response("") }),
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
    async connect(given) {
      calls.push(["connect", given.container === container]);
      await connect(given);
    },
    async install(given) {
      calls.push(["install", given.container === container]);
      await install(given);
    },
    record: files.record,
    lender,
    log: (message) => lines.push(message),
  });
  return {
    lines,
    calls,
    container,
    files,
    guest,
    lease,
    outputs,
    signals,
    names: () => calls.map(([name, detail]) => (name === "exec" ? detail : name)),
    start: (launch = fresh) =>
      guest.start({ launch, lease: lease.signal, waitUntil() {}, begin, changed() {} }),
    crash(error) {
      container.running = false;
      exited.reject(error);
    },
  };
}

async function settled(promise) {
  return Promise.race([promise.then(() => true), turn(undefined).then(() => false)]);
}

test("a new container starts closed and gets its network first", async () => {
  const { calls, guest, names, start } = setup();
  await start();
  assert.deepEqual(names(), ["start", "connect", "install", "supervisor"]);
  assert.deepEqual(calls[0][1], { image, ...fixed });
  assert.equal(await guest.snapshot(), copy);
});

test("the most memory of a Container is logged once it ends", async () => {
  const { container, files, lines, start } = setup();
  await start();
  const output = await files.memory.promise;
  output.enqueue(new TextEncoder().encode("1024 1536 8000 0\n"));
  await turn();
  await turn();
  assert.deepEqual(lines, []);
  await container.destroy();
  await turn();
  assert.deepEqual(lines, ["memory used"]);
});

test("Chrome waits for Pateat and the files, and the screen for neither", async () => {
  const installed = Promise.withResolvers();
  const listed = Promise.withResolvers();
  const { files, start } = setup({
    install: () => installed.promise,
    report: () => listed.promise,
  });
  const starting = start();
  await turn();
  await turn();
  assert.deepEqual(files.steps, ["mount in", "mount out", "report"]);
  installed.resolve();
  await turn();
  await turn();
  assert.deepEqual(files.screens, ["open"]);
  listed.resolve("");
  await starting;
  assert.deepEqual(files.screens, ["open", "chrome"]);
});

test("the files are mounted before Chrome and reported on request", async () => {
  let text = "";
  const { files, start } = setup({ report: () => text });
  const browser = await start();
  assert.deepEqual(files.steps, ["mount in", "mount out", "report"]);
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
});

// The synthetic supervisor never confirms an exit, so only watch what comes
// before the request.
const closing = (browser) => {
  browser.close().catch(() => {});
};

test("the mount and the screen are gone before Chrome is asked to close", async () => {
  const { files, lease, start } = setup();
  const browser = await start();
  assert.equal(await browser.screen.ready(), true);
  files.steps.length = 0;
  closing(browser);
  await turn();
  await turn();
  assert.deepEqual(files.steps, ["report", "unmount in", "unmount out"]);
  assert.deepEqual(files.screens, ["open", "chrome", "end"]);
  lease.abort();
});

test("the end of a browser is no failure of its screen", async () => {
  const { files, lease, lines, start } = setup();
  const browser = await start();
  assert.equal(await browser.screen.ready(), true);
  lease.abort();
  await turn();
  await turn();
  assert.deepEqual(files.screens, ["open", "chrome", "end"]);
  assert.equal(browser.screen.failed(), true);
  assert.deepEqual(lines, []);
});

test("a storage that does not answer holds up neither replies nor a save", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let text = "";
  const { files, signals, start } = setup({
    report: () => text,
    unmount: (argv) => (argv.includes("--lazy") ? 0 : 32),
  });
  const browser = await start();
  text = unanswered;
  files.steps.length = 0;
  const first = browser.report();
  await turn();
  assert.equal(await settled(first), false);
  t.mock.timers.tick(20_000);
  await first;
  // The next one does not wait again, and does not start another process.
  await browser.report();
  assert.deepEqual(files.steps, ["report"]);
  const supervisor = signals[0];
  closing(browser);
  await turn();
  await turn();
  assert.deepEqual(files.steps, [
    "report",
    "unmount in",
    "unmount out",
    "kill",
    "unmount --lazy in",
    "unmount --lazy out",
  ]);
  assert.equal(supervisor.aborted, false);
});

// Lets a script run while time passes in the steps of the runtime's own timers.
async function wait(t, seconds) {
  for (let left = seconds; left > 0; left -= 5) {
    t.mock.timers.tick(5000);
    // oxlint-disable-next-line no-await-in-loop -- Time passes in order.
    for (let turns = 10; turns > 0; turns -= 1) await turn();
  }
}

for (const [what, look, expected] of [
  ["that answers stays", () => 1, []],
  [
    "that no longer answers during a script is replaced",
    (name) => (name === "out" ? new Promise(() => {}) : 1),
    ["kill", "unmount --lazy in", "unmount --lazy out", "mount in", "mount out"],
  ],
])
  test(`a mount ${what}`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { files, lease, outputs, start } = setup({ look });
    const browser = await start();
    files.steps.length = 0;
    const script = assert.rejects(
      browser.run({ script: "1", tab: 1 }, new AbortController().signal),
    );
    await wait(t, 15);
    assert.deepEqual(files.steps, []);
    await wait(t, 80);
    assert.deepEqual(
      files.steps.filter((step) => !step.startsWith("look")),
      expected,
    );
    lease.abort();
    outputs.at(-1).close();
    await script;
    // Nothing looks at the mounts between two scripts.
    files.steps.length = 0;
    await wait(t, 60);
    assert.deepEqual(files.steps, []);
  });

test("a script that has to stop does not wait long for a silent mount", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { files, lease, outputs, start } = setup({ look: () => new Promise(() => {}) });
  const browser = await start();
  const stop = new AbortController();
  const script = assert.rejects(browser.run({ script: "1", tab: 1 }, stop.signal));
  await wait(t, 5);
  files.steps.length = 0;
  stop.abort();
  await wait(t, 5);
  assert.deepEqual(files.steps, ["look in", "look out"]);
  await wait(t, 10);
  assert.equal(files.steps.at(-1), "mount out");
  lease.abort();
  outputs.at(-1).close();
  await script;
});

test("a report that ran during a kill does not count", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let text = "";
  const { files, start } = setup({
    report: () => text,
    unmount: (argv) => (argv.includes("--lazy") ? 0 : 32),
  });
  const browser = await start();
  const cut = Promise.withResolvers();
  text = cut.promise;
  const late = browser.report();
  await wait(t, 20);
  await late;
  closing(browser);
  await wait(t, 5);
  assert(files.steps.includes("kill"));
  cut.resolve('{"name":"a","bytes":1}\n');
  await wait(t, 5);
  assert.deepEqual(files.recorded, [[]]);
});

test("a mount that does not come back is tried again, and the profile is saved", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let broken = false;
  let tries = 0;
  const { lease, lines, outputs, start } = setup({
    look: () => (broken ? new Promise(() => {}) : 1),
    mount(name) {
      if (!broken || name === "in") return true;
      tries += 1;
      return false;
    },
  });
  const browser = await start();
  broken = true;
  const script = assert.rejects(browser.run({ script: "1", tab: 1 }, new AbortController().signal));
  await wait(t, 140);
  assert(tries > 1);
  assert(lines.filter((line) => line === "mount lost").length > 1);
  outputs.at(-1).close();
  await script;
  const closed = browser.close();
  closed.catch(() => {});
  await wait(t, 20);
  // It now waits for the supervisor, and no longer for the files.
  assert.equal(await settled(closed), false);
  lease.abort();
});

test("only a busy mount is detached", async () => {
  const { files, lease, start } = setup({
    unmount: (argv) => (named(argv) === "in" && !argv.includes("--lazy") ? 32 : 0),
  });
  const browser = await start();
  files.steps.length = 0;
  closing(browser);
  await turn();
  await turn();
  assert.deepEqual(files.steps, [
    "report",
    "unmount in",
    "unmount out",
    "kill",
    "unmount --lazy in",
  ]);
  lease.abort();
});

test("Chrome does not start without the mount", async () => {
  let begun = 0;
  const { files, start } = setup({ report: () => null, begin: async () => (begun += 1) });
  await assert.rejects(start(), ({ cause }) => /Unavailable files/u.test(cause.message));
  assert.equal(begun, 0);
  assert(!files.screens.includes("chrome"));
});

test("Chrome is not closed for a copy that would contain the mount", async () => {
  const { start } = setup({ unmount: () => 32 });
  const browser = await start();
  await assert.rejects(browser.close(), /Unavailable files/u);
});

test("a site reset asks the supervisor and then lists the tabs", async () => {
  const { container, outputs, start } = setup();
  const { exec } = container;
  const answers = {
    supervisor: (line) =>
      line === "open\n"
        ? "started\n"
        : line.replace(/^clear (\S+) example\.com\n$/u, "cleared $1\n"),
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
    if (role === "desk") return process;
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
  assert.deepEqual(written, ["supervisor", "supervisor", "browse"]);
});

test("a restore names the copy and no image", async () => {
  const { calls, start } = setup();
  await start({ kind: "restore", snapshot: copy });
  assert.deepEqual(calls[0][1], { containerSnapshot: { id: "copy" }, ...fixed });
});

// It cannot be started here. move.test.mjs moves real files.
function outdated() {
  const asked = [];
  const begun = [];
  const lender = () => ({
    async lend(id) {
      asked.push([id, fixture.names()]);
      throw new Error("synthetic");
    },
    async endLoan() {
      asked.push("end");
    },
  });
  const fixture = setup({ lender, begin: async (emptied) => begun.push(emptied) });
  return { ...fixture, asked, begun };
}
const old = { kind: "restore", snapshot: `old sha256:${"b".repeat(64)}` };
const tries = [["old", ["start"]], "end", ["old", ["start"]], "end"];

test("a copy from another image is moved before anything else", async () => {
  const { calls, names, start, asked, begun } = outdated();
  await assert.rejects(start(old), { reason: "logins_unavailable" });
  assert.deepEqual(calls[0][1], { image, ...fixed });
  assert.deepEqual([asked, names(), begun], [tries, ["start"], []]);
});

test("a copy that was given up is not needed", async () => {
  const { lines, names, start, asked, begun } = outdated();
  await start({ ...old, optional: true });
  // Two tries. Nothing else tells why the logins are gone.
  assert.deepEqual(lines, ["profile not moved", "profile not moved"]);
  assert.deepEqual(asked, tries);
  assert.deepEqual(names(), ["start", "connect", "install", "supervisor"]);
  assert.deepEqual(begun, [true]);
});

// Its archive begins and never ends.
const endless = () => ({
  lend: async () => {},
  loanSize: async () => 1024,
  loanPart: async () => new ReadableStream({}),
  endLoan: async () => {},
});
test("a copy that is only slow to move is never given up", { timeout: 5000 }, async (t) => {
  const { timeout } = AbortSignal;
  // Such a timer does not keep Node running.
  const awake = setInterval(() => {}, 1000);
  t.after(() => clearInterval(awake));
  // The limit of the move is over at once. The others stay.
  t.mock.method(AbortSignal, "timeout", (ms) => timeout.call(AbortSignal, ms > 60_000 ? 50 : ms));
  const begun = [];
  const fixture = setup({ lender: endless, begin: async (emptied) => begun.push(emptied) });
  const { exec } = fixture.container;
  fixture.container.exec = async (argv, options) => {
    if (!argv.at(-1).includes("/home/guest/profile.")) return exec(argv, options);
    const ended = Promise.withResolvers();
    if (/mkdir|rm -rf/u.test(argv.at(-1))) ended.resolve(0);
    return { exitCode: ended.promise, stdin: new WritableStream(), kill: ended.resolve };
  };
  const refused = { reason: "logins_unavailable" };
  await assert.rejects(fixture.start({ ...old, optional: true }), refused);
  assert.deepEqual([fixture.lines, begun], [["profile not moved"], []]);
});

test("nor does a copy of this image start again then", async () => {
  const begun = [];
  const { calls, start } = setup({ begin: async (emptied) => begun.push(emptied) });
  await start({ kind: "restore", snapshot: copy, optional: true });
  assert.deepEqual(calls[0][1], { image, ...fixed });
  assert.deepEqual(begun, [true]);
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

  for (const step of ["connect", "install"])
    test(`${what} during ${step} ends the start`, { timeout: 5000 }, async () => {
      let given;
      const hang = ({ signal }) => {
        given = signal;
        return new Promise(() => {});
      };
      const fixture = setup({ [step]: hang });
      const starting = fixture.start();
      await turn();
      end(fixture);
      await assert.rejects(
        starting,
        step === "connect" ? lost : { message: "Unavailable browser" },
      );
      assert(given.aborted && !fixture.files.screens.includes("chrome"));
    });
}

for (const step of ["connect", "install"])
  test(`a failed ${step} never starts Chrome`, async () => {
    const { files, start } = setup({ [step]: () => Promise.reject(new Error("synthetic")) });
    await assert.rejects(start(), ({ message, cause }) =>
      [message, cause?.message].includes("synthetic"),
    );
    assert(!files.screens.includes("chrome"));
  });

const crashed = { kind: "restore", snapshot: copy };
for (const [when, faults] of Object.entries({
  "before the network": { connect: () => new Promise(() => {}) },
  "during the preparation": { install: () => new Promise(() => {}) },
  "right before Chrome": {},
}))
  test(`a crash ${when} keeps the saved copy for the next try`, async () => {
    const begun = [];
    const fixture = setup({ ...faults, begin: async () => begun.push("begin") });
    const starting = fixture.start(crashed);
    if (faults.connect || faults.install) await turn();
    // oxlint-disable-next-line no-await-in-loop -- One step after another.
    else while (!fixture.names().includes("supervisor")) await Promise.resolve();
    fixture.crash(new Error("synthetic"));
    await assert.rejects(starting, { reason: "logins_unavailable" });
    assert.deepEqual(begun, []);
  });

const failing = (launch) =>
  setup({ begin: () => Promise.reject(new Error("synthetic")) }).start(launch);
test("a Chrome that does not start keeps the saved copy too", async () => {
  await assert.rejects(failing(crashed), { reason: "logins_unavailable" });
  // Without a copy, or without a need for it, there is nothing to wait for.
  const final = { message: "Unavailable browser" };
  await assert.rejects(failing({ kind: "fresh" }), final);
  await assert.rejects(failing({ ...crashed, optional: true }), final);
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
