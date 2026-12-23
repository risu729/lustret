import { openSupervisor } from "./guest.mjs";

const started = "started\n";

function check(ok) {
  if (!ok) throw new Error("Unconfirmed browser exit");
}

// Own the pipes of one Chrome run from startup to exit. Call under an
// exclusive launch lease after installing the approved extensions. The
// lease signal ends the run on lease loss or a missed startup deadline.
//
// Losing these pipes loses the only proof of a clean exit. A Durable Object
// can be evicted between requests while its SQLite rows stay behind, so
// waitUntil keeps this run in memory. After a restart no code can rebuild
// the returned handle. The caller must then discard the guest unsaved.
export async function startBrowser({ container, lease, waitUntil }) {
  const run = new AbortController();
  const signal = AbortSignal.any([lease, run.signal]);
  const aborted = Promise.withResolvers();
  aborted.promise.catch(() => {});
  const interrupt = () => aborted.reject(new Error("Interrupted browser run"));
  signal.addEventListener("abort", interrupt, { once: true });

  let expected = started;
  let received = "";
  const ready = Promise.withResolvers();
  ready.promise.catch(() => {});

  // Output must always be a prefix of what this side has asked for. An early
  // or foreign acknowledgement fails here, however late it is read.
  async function read(stdout) {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for await (const chunk of stdout) {
      received += decoder.decode(chunk, { stream: true });
      check(expected.startsWith(received));
      if (received === started) ready.resolve();
    }
    decoder.decode();
  }

  async function supervise() {
    try {
      const guest = await Promise.race([aborted.promise, openSupervisor(container, signal)]);
      const input = guest.stdin.getWriter();
      input.closed.catch(() => {});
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
  // Settles on every exit, including a crash. It carries no verdict.
  const ended = running
    .then(({ exit }) => exit)
    .then(
      () => ready.reject(new Error("Unconfirmed browser exit")),
      () => {},
    )
    .finally(() => {
      signal.removeEventListener("abort", interrupt);
      run.abort();
    });
  waitUntil(ended);

  let closing = false;
  async function close() {
    check(!closing);
    closing = true;
    try {
      const { input, exit } = await running;
      signal.throwIfAborted();
      check(received === started);
      const id = crypto.randomUUID();
      expected = `${started}closed ${id}\n`;
      const [[code]] = await Promise.all([
        exit,
        input.write(new TextEncoder().encode(`close ${id}\n`)).then(() => input.close()),
      ]);
      lease.throwIfAborted();
      check(code === 0 && received === expected);
    } catch {
      run.abort();
      throw new Error("Unconfirmed browser exit");
    }
  }

  try {
    await ready.promise;
  } catch {
    run.abort();
    throw new Error("Unavailable browser");
  }
  return { close, ended };
}

// Stop an idle temporary task and publish its profile for the same task.
// Only the coordinator decides that the task is idle. It supplies the guest
// operations: snapshot captures the stopped browser's disk while the guest
// manager is alive, and stop resolves after confirmed guest shutdown.
export async function saveIdle({ task, scope, revision, browser, guest }) {
  // A refused idle stop leaves the task and its browser as they were.
  const saving = task.beginIdleStop(scope, revision);
  let stopped = false;
  try {
    await browser.close();
    const handle = await guest.snapshot();
    await guest.stop();
    stopped = true;
    return task.saved(scope, saving, handle);
  } catch {
    // Retire access before waiting for the guest. A failed stop surfaces to
    // the caller, which must keep the guest fenced.
    task.end(scope);
    if (!stopped) await guest.stop();
    throw new Error("Unsaved temporary profile");
  }
}
