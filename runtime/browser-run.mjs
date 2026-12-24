import { openSupervisor, openView } from "./guest.mjs";

const started = "started\n";
// The guest supervisor gives Chrome 15 seconds to stop. Allow for the exec.
const closeLimit = 30_000;
// It waits 20 seconds for a connection to a view, and as long for Chrome and the
// connection to end it.
const viewLimit = 60_000;

function check(ok) {
  if (!ok) throw new Error("Unconfirmed browser exit");
}

const ignore = () => {};
const clearAnswers = (id) => [`cleared ${id}\n`, `failed ${id}\n`];

// An aborted exec can still deliver its process. Nobody will use it.
function discard(guest) {
  guest.exitCode.catch(ignore);
  guest.stdout.cancel().catch(ignore);
  guest.stdin.abort().catch(ignore);
}

// Own the pipes of one Chrome run from startup to exit. Call under an
// exclusive launch lease after installing the approved extensions. The
// lease signal ends the run on lease loss or a missed startup deadline.
//
// Losing these pipes loses the only proof of a clean exit. A Durable Object
// can leave memory while its SQLite rows stay behind. Pending work prevents
// that for a limited time, and so does an incoming event. Set an alarm for
// every minute of the run and call hold from it to get both. A deployment or
// a host failure still ends the connection. No code can rebuild the returned
// handle, so the new instance must call restarted on the task and stop the
// guest.
export async function startBrowser({ container, lease, waitUntil }) {
  const run = new AbortController();
  const signal = AbortSignal.any([lease, run.signal]);
  const aborted = Promise.withResolvers();
  aborted.promise.catch(ignore);
  const interrupt = () => aborted.reject(new Error("Interrupted browser run"));
  signal.addEventListener("abort", interrupt, { once: true });

  const ready = Promise.withResolvers();
  ready.promise.catch(ignore);
  // Every transcript that this side allows now, and who waits for its end.
  let allowed = [started];
  let answered = ready.resolve;
  let received = "";

  // Output must always be a prefix of what this side has asked for. An early
  // or foreign acknowledgement fails here, however late it is read.
  async function read(stdout) {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for await (const chunk of stdout) {
      received += decoder.decode(chunk, { stream: true });
      check(allowed.some((text) => text.startsWith(received)));
      if (allowed.includes(received)) answered(received);
    }
    decoder.decode();
  }

  async function supervise() {
    try {
      signal.throwIfAborted();
      const opening = openSupervisor(container, signal);
      opening.then((late) => signal.aborted && discard(late), ignore);
      const guest = await Promise.race([aborted.promise, opening]);
      const input = guest.stdin.getWriter();
      input.closed.catch(ignore);
      const exit = Promise.race([
        aborted.promise,
        Promise.all([guest.exitCode, read(guest.stdout)]),
      ]);
      exit.catch(ready.reject);
      return { input, exit };
    } catch (error) {
      ready.reject(error);
      throw error;
    }
  }

  const running = supervise();
  // Settles on every exit, including a crash. It carries no verdict. After an
  // unrequested exit the coordinator must end the task and stop the guest.
  const ended = running
    .then(({ exit }) => exit)
    .then(() => ready.reject(new Error("Unconfirmed browser exit")), ignore)
    .finally(() => {
      signal.removeEventListener("abort", interrupt);
      run.abort();
    });
  // Each call is new pending work with its own time limit.
  const hold = () => waitUntil(ended);
  hold();

  let asked = false;
  // The caller sends one request at a time and none after close.
  // answers gives the possible next outputs for the ID of the request.
  async function ask(verb, answers, ...args) {
    const { input } = await running;
    signal.throwIfAborted();
    check(!asked && allowed.length === 1 && received === allowed[0]);
    asked = true;
    const id = crypto.randomUUID();
    allowed = answers(id).map((answer) => received + answer);
    const answer = new Promise((resolve) => {
      answered = resolve;
    });
    await input.write(new TextEncoder().encode(`${[verb, id, ...args].join(" ")}\n`));
    return { id, input, answer };
  }
  const lost = ended.then(() => {
    throw new Error("Lost browser");
  });
  lost.catch(ignore);

  // Delete one site's data. Resolve to whether Chrome confirmed the deletion. The
  // supervisor limits each step. If it gives up, the run ends.
  async function clear(domain) {
    const { answer } = await ask("clear", clearAnswers, domain);
    const [cleared] = allowed;
    const text = await Promise.race([lost, answer]);
    allowed = [received];
    asked = false;
    return text === cleared;
  }

  // Resolves once the supervisor waits for the connection to a view. end closes
  // it and resolves once the browser takes requests again.
  async function announce() {
    const { id, answer } = await ask("view", (name) => {
      const opened = `viewing ${name}\n`;
      // The supervisor can give up before this side has read the first line.
      return [opened, `${opened}viewed ${name}\n`];
    });
    const [, whole] = allowed;
    await Promise.race([lost, answer]);
    const over = new Promise((resolve) => {
      if (received === whole) resolve();
      answered = resolve;
    });
    allowed = [whole];
    const connection = new AbortController();
    let ending;
    async function finish() {
      connection.abort();
      const late = setTimeout(() => run.abort(), viewLimit);
      await Promise.race([lost, over]).finally(() => clearTimeout(late));
      asked = false;
    }
    const end = () => (ending ??= finish());
    return { id, end, until: AbortSignal.any([signal, connection.signal]) };
  }
  let announced = null;
  // Let the owner act in the tabs. Resolves to the pipes of the connection. One
  // that fails or ends early leaves the browser as it is.
  async function view() {
    check(!asked);
    announced = announce();
    const { id, end, until } = await announced;
    try {
      const connecting = openView(container, id, until);
      connecting.then((unused) => until.aborted && discard(unused), ignore);
      const opened = await Promise.race([lost, connecting]);
      opened.exitCode.catch(ignore);
      return { stdin: opened.stdin, stdout: opened.stdout, end };
    } catch {
      await end();
      throw new Error("Unavailable view");
    }
  }

  let closing = false;
  async function close() {
    check(!closing);
    closing = true;
    // The run's own signal ends with the exit. Its input may settle later or
    // never, so the limit and the lease must end this exchange themselves.
    const refused = Promise.withResolvers();
    refused.promise.catch(ignore);
    const refuse = () => refused.reject(new Error("Interrupted browser exit"));
    const late = setTimeout(refuse, closeLimit);
    lease.addEventListener("abort", refuse, { once: true });
    async function exchange() {
      const { exit } = await running;
      await announced?.then(({ end }) => end(), ignore);
      const [[code]] = await Promise.all([
        exit,
        ask("close", (id) => [`closed ${id}\n`]).then(({ input }) => input.close()),
      ]);
      check(code === 0 && received === allowed[0]);
    }
    try {
      await Promise.race([refused.promise, exchange()]);
      lease.throwIfAborted();
    } catch {
      run.abort();
      throw new Error("Unconfirmed browser exit");
    } finally {
      clearTimeout(late);
      lease.removeEventListener("abort", refuse);
    }
  }

  try {
    await ready.promise;
  } catch {
    run.abort();
    throw new Error("Unavailable browser");
  }
  return { clear, close, ended, hold, view };
}

// Stop an idle temporary task and publish its profile for the same task.
// Only the coordinator decides that the task is idle. It supplies the lease
// of the browser run and the guest operations. snapshot captures the stopped
// browser's disk while the guest manager is alive. stop resolves only after
// confirmed guest shutdown and must settle within its own time limit.
export async function saveIdle({ task, scope, revision, lease, browser, guest }) {
  let stopping;
  const stop = () => (stopping ??= Promise.try(() => guest.stop()));

  // Retire access before waiting for the guest. Always try both.
  async function abandon() {
    let ended = true;
    try {
      task.end(scope);
    } catch {
      ended = false;
    }
    // On this error the caller must keep the guest fenced.
    await stop().catch(() => {
      throw new Error("Unconfirmed guest shutdown");
    });
    // The guest has stopped, so no operation may run. The caller must end the
    // task before it admits anything else.
    if (!ended) throw new Error("Unended temporary task");
  }

  let saving;
  try {
    saving = task.beginIdleStop(scope, revision);
  } catch (error) {
    try {
      task.status(scope);
    } catch {
      // The task has expired or ended. Its browser must not keep running.
      await abandon();
      throw new Error("Unsaved temporary profile");
    }
    // A refused idle stop leaves the task and its browser as they were.
    throw error;
  }

  const lost = Promise.withResolvers();
  lost.promise.catch(ignore);
  const revoke = () => lost.reject(new Error("Lost browser lease"));
  lease.addEventListener("abort", revoke, { once: true });
  try {
    lease.throwIfAborted();
    await browser.close();
    const handle = await Promise.race([lost.promise, guest.snapshot()]);
    await Promise.race([lost.promise, stop()]);
    // Publish in the same turn as this check.
    lease.throwIfAborted();
    return task.saved(scope, saving, handle);
  } catch {
    await abandon();
    throw new Error("Unsaved temporary profile");
  } finally {
    lease.removeEventListener("abort", revoke);
  }
}
