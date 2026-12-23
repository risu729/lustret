import { openSupervisor } from "./guest.mjs";

const started = "started\n";
// The guest supervisor gives Chrome 15 seconds to stop. Allow for the exec.
const closeLimit = 30_000;

function check(ok) {
  if (!ok) throw new Error("Unconfirmed browser exit");
}

const ignore = () => {};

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

  let expected = started;
  let received = "";
  const ready = Promise.withResolvers();
  ready.promise.catch(ignore);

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
  // Settles on every exit, including a crash. It carries no verdict.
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

  let closing = false;
  async function close() {
    check(!closing);
    closing = true;
    const late = setTimeout(() => run.abort(), closeLimit);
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
    } finally {
      clearTimeout(late);
    }
  }

  try {
    await ready.promise;
  } catch {
    run.abort();
    throw new Error("Unavailable browser");
  }
  return { close, ended, hold };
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
    let failure;
    try {
      task.end(scope);
    } catch (error) {
      failure = error;
    }
    // On this error the caller must keep the guest fenced.
    await stop().catch(() => {
      throw new Error("Unconfirmed guest shutdown");
    });
    if (failure) throw failure;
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
