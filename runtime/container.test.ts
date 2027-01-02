import assert from "node:assert/strict";
import { setImmediate as turn } from "node:timers/promises";
import { test, vi } from "vitest";
import { containerGuest } from "./container.ts";

type Options = Parameters<typeof containerGuest>[0];
type Launch = Parameters<ReturnType<typeof containerGuest>["start"]>[0]["launch"];

const digest = `sha256:${"a".repeat(64)}`;
const image = `registry.example/browser@${digest}`;
const copy = `copy ${digest}`;
const fixed = {
  instance: "standard-1" as const,
  entrypoint: ["/usr/bin/sleep", "infinity"],
  enableInternet: false,
};
const fresh: Launch = { kind: "fresh" };
const lost = { name: "Error", message: "Lost container" };

// A process that has ended already.
const quick = (code, text = "") => ({ exitCode: code, stdout: new Response(text).body });

// What the guest does with the files of the task, as sync.test.ts does in detail.
interface Faults {
  answer?: (name: string, given: any) => unknown;
}
function filesystem({ answer = () => [] }: Faults) {
  const steps = [];
  const screens = [];
  const memory = Promise.withResolvers<ReadableStreamDefaultController>();
  return {
    steps,
    screens,
    memory,
    exec(argv) {
      // It measures until its Container ends.
      if (argv.at(-1) === "memory") {
        const stdout = new ReadableStream({ start: memory.resolve });
        return { exitCode: new Promise(() => {}), stdout, stdin: new WritableStream() };
      }
      if (argv.at(-1).includes("exec rm -rf")) return quick(0);
      if (argv.at(-1) !== "files") return null;
      const order = Promise.withResolvers<object>();
      const text = order.promise.then(async (given) => {
        const [name] = Object.keys(given);
        steps.push(name);
        const lines = (await answer(name, given[name])) as unknown[];
        return lines.map((line) => `${JSON.stringify(line)}\n`).join("");
      });
      const stdin = new WritableStream({
        write: (chunk) => order.resolve(JSON.parse(new TextDecoder().decode(chunk))),
      });
      const stdout = new ReadableStream({
        async start(output) {
          output.enqueue(new TextEncoder().encode(await text));
          output.close();
        },
      });
      return { exitCode: text.then(() => 0), stdout, stdin };
    },
  };
}

interface Setup extends Faults {
  connect?: (given: any) => Promise<unknown>;
  install?: (given: any) => Promise<unknown>;
  begin?: (...args: any[]) => Promise<any>;
  destroy?: () => Promise<void>;
  wanted?: string[];
  lender?: (...args: any[]) => object;
}
// A synthetic Container whose supervisor reports started at once. running and
// monitor follow Cloudflare's reference.
function setup({
  connect = async () => {},
  install = async () => {},
  begin = async () => {},
  destroy,
  wanted = [],
  lender = () => assert.fail("Nothing to move"),
  ...faults
}: Setup = {}) {
  const lines = [];
  const recorded = [];
  const files = filesystem(faults);
  const calls = [];
  const signals = [];
  const outputs = [];
  const lease = new AbortController();
  let exited: PromiseWithResolvers<void>;
  const container = {
    running: false,
    start(options) {
      if (container.running) throw new Error("already running");
      container.running = true;
      exited = Promise.withResolvers<void>();
      calls.push(["start", options]);
    },
    monitor: () => exited.promise,
    async exec(argv, { signal }) {
      signal.throwIfAborted();
      const process = files.exec(argv);
      if (process) return process;
      if (argv.includes("desk")) {
        files.screens.push("open");
        const { promise, resolve } = Promise.withResolvers<number>();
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
    container: container as unknown as Options["container"],
    image,
    instance: "standard-1" as unknown as Options["instance"],
    async connect(given) {
      calls.push(["connect", (given.container as unknown) === container]);
      await connect(given);
    },
    async install(given) {
      calls.push(["install", (given.container as unknown) === container]);
      await install(given);
    },
    files: { wanted: () => wanted, record: async (...args) => void recorded.push(args) },
    lender: lender as Options["lender"],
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
    recorded,
    signals,
    names: () => calls.map(([name, detail]) => (name === "exec" ? detail : name)),
    start: (launch: Launch = fresh) =>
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
  output.close();
  await turn();
  await turn();
  assert.deepEqual(lines, ["memory used"]);
});

test("Chrome waits for Pateat, and neither for the screen nor for earlier files", async () => {
  const installed = Promise.withResolvers<void>();
  const { files, start } = setup({
    install: () => installed.promise,
    wanted: ["out/a"],
    answer: () => new Promise(() => {}),
  });
  const starting = start();
  await turn();
  await turn();
  assert.deepEqual([files.steps, files.screens], [["fetch"], ["open"]]);
  installed.resolve();
  await starting;
  assert.deepEqual(files.screens, ["open", "chrome"]);
});

test("the files are recorded on request, and a failure hides nothing", async () => {
  let fail = false;
  const file = { name: "a b.txt", bytes: 3, etag: "a" };
  const { files, lines, recorded, start } = setup({
    answer() {
      if (fail) throw new Error("synthetic");
      const { name, ...rest } = file;
      return [{ path: `out/${name}`, state: "stored", ...rest }];
    },
  });
  const browser = await start();
  assert.deepEqual(files.steps, []);
  await browser.report();
  fail = true;
  await browser.report();
  assert.deepEqual(files.steps, ["store", "store"]);
  assert.deepEqual(recorded, [[[file], []]]);
  assert.deepEqual(lines, ["files not stored"]);
});

// Lets the supervisor confirm the exit that it is asked for.
function confirm({ container, outputs }) {
  const { exec } = container;
  container.exec = async (argv, options) => {
    const process = await exec(argv, options);
    if (argv.at(-1) !== "supervisor") return process;
    const output = outputs.at(-1);
    const exit = Promise.withResolvers<number>();
    const stdin = new WritableStream({
      write(chunk) {
        const line = new TextDecoder().decode(chunk);
        const text = line === "open\n" ? "started\n" : line.replace(/^close/u, "closed");
        output.enqueue(new TextEncoder().encode(text));
      },
      close() {
        output.close();
        exit.resolve(0);
      },
    });
    return { ...process, stdin, exitCode: exit.promise };
  };
}

test("a copy is made without the screen, Chrome and the files", async () => {
  const fixture = setup();
  const { files, start } = fixture;
  confirm(fixture);
  const browser = await start();
  assert.equal(await browser.screen.ready(), true);
  browser.ended.then(() => files.steps.push("ended"));
  await browser.close();
  assert.deepEqual(files.steps, ["store", "ended", "clear"]);
  assert.deepEqual(files.screens, ["open", "end"]);
});

test("no copy is made that could contain the files of the task", async () => {
  const fixture = setup({
    answer(name) {
      if (name === "clear") throw new Error("synthetic");
      return [];
    },
  });
  confirm(fixture);
  const browser = await fixture.start();
  await assert.rejects(browser.close(), /synthetic|Unavailable files/u);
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

// It cannot be started here. move.test.ts moves real files.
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
const old: Launch = { kind: "restore", snapshot: `old sha256:${"b".repeat(64)}` };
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
  t.onTestFinished(() => clearInterval(awake));
  // The limit of the move is over at once. The others stay.
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
    timeout.call(AbortSignal, ms > 60_000 ? 50 : ms),
  );
  const begun = [];
  const fixture = setup({ lender: endless, begin: async (emptied) => begun.push(emptied) });
  const { exec } = fixture.container;
  fixture.container.exec = async (argv, options): Promise<any> => {
    if (!argv.at(-1).includes("/home/guest/profile.")) return exec(argv, options);
    const ended = Promise.withResolvers<number>();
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

const crashed: Launch = { kind: "restore", snapshot: copy };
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
