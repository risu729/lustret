import { type Executor, openSupervisor, type Piped } from "./guest.ts";
import type { Scope } from "./operations.ts";

const shown = "screen\n";
const started = `${shown}started\n`;
// The guest supervisor gives Chrome 15 seconds to stop. Allow for the exec.
const closeLimit = 30_000;

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Unconfirmed browser exit");
}

const ignore = () => {};
const clearAnswers = (id: string) => [`cleared ${id}\n`, `failed ${id}\n`];

// An aborted exec can still deliver its process. Nobody will use it.
function discard(guest: Piped) {
  guest.exitCode.catch(ignore);
  guest.stdout.cancel().catch(ignore);
  guest.stdin.abort().catch(ignore);
}

export type BrowserRun = Awaited<ReturnType<typeof startBrowser>>;
interface Options {
  container: Executor;
  lease: AbortSignal;
  waitUntil: (work: Promise<unknown>) => void;
  attend: () => Promise<void>;
}
// Own the pipes of one Chrome run from startup to exit. Call under an
// exclusive launch lease after installing the approved extensions. The
// lease signal ends the run on lease loss or a missed startup deadline. attend
// runs between the start of the screen and the start of Chrome.
//
// Losing these pipes loses the only proof of a clean exit. A Durable Object
// can leave memory while its SQLite rows stay behind. Pending work prevents
// that for a limited time, and so does an incoming event. Set an alarm for
// every minute of the run and call hold from it to get both. A deployment or
// a host failure still ends the connection. No code can rebuild the returned
// handle, so the new instance must call restarted on the task and stop the
// guest.
export async function startBrowser({ container, lease, waitUntil, attend }: Options) {
  const run = new AbortController();
  const signal = AbortSignal.any([lease, run.signal]);
  const aborted = Promise.withResolvers<never>();
  aborted.promise.catch(ignore);
  const interrupt = () => aborted.reject(new Error("Interrupted browser run"));
  signal.addEventListener("abort", interrupt, { once: true });

  const ready = Promise.withResolvers<string>();
  ready.promise.catch(ignore);
  // Every transcript that this side allows now, and who waits for its end.
  let allowed = [shown];
  let answered = ready.resolve;
  let received = "";

  // Output must always be a prefix of what this side has asked for. An early
  // or foreign acknowledgement fails here, however late it is read.
  async function read(stdout: ReadableStream<Uint8Array>) {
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
  async function ask(verb: string, answers: (id: string) => string[], ...args: string[]) {
    const { input } = await running;
    signal.throwIfAborted();
    check(!asked && allowed.length === 1 && received === allowed[0]);
    asked = true;
    const id = crypto.randomUUID();
    allowed = answers(id).map((answer) => received + answer);
    const answer = new Promise<string>((resolve) => {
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
  async function clear(domain: string) {
    const { answer } = await ask("clear", clearAnswers, domain);
    const [cleared] = allowed;
    const text = await Promise.race([lost, answer]);
    allowed = [received];
    asked = false;
    return text === cleared;
  }

  let closing = false;
  async function close() {
    check(!closing);
    closing = true;
    // The run's own signal ends with the exit. Its input may settle later or
    // never, so the limit and the lease must end this exchange themselves.
    const refused = Promise.withResolvers<never>();
    refused.promise.catch(ignore);
    const refuse = () => refused.reject(new Error("Interrupted browser exit"));
    const late = setTimeout(refuse, closeLimit);
    lease.addEventListener("abort", refuse, { once: true });
    async function exchange() {
      const { exit } = await running;
      const [[code]] = await Promise.all([
        exit,
        ask("close", (id) => [`closed ${id}\n`]).then(({ input }) => input.close()),
      ]);
      check(code === 0 && received === allowed[0]);
    }
    try {
      await Promise.race([refused.promise, exchange()]);
      lease.throwIfAborted();
    } catch (error) {
      run.abort();
      throw new Error("Unconfirmed browser exit", { cause: error });
    } finally {
      clearTimeout(late);
      lease.removeEventListener("abort", refuse);
    }
  }

  try {
    await ready.promise;
    const { input } = await running;
    await Promise.race([lost, attend()]);
    allowed = [started];
    const open = new Promise<string>((resolve) => {
      answered = resolve;
    });
    await input.write(new TextEncoder().encode("open\n"));
    await Promise.race([lost, open]);
  } catch (error) {
    run.abort();
    throw new Error("Unavailable browser", { cause: error });
  }
  return { clear, close, ended, hold };
}

interface Idle<Saved> {
  task: {
    beginIdleStop(scope: Scope, revision: number): number;
    saved(scope: Scope, revision: number, snapshot: string): Saved;
    status(scope: Scope): unknown;
    end(scope: Scope): void;
  };
  scope: Scope;
  revision: number;
  lease: AbortSignal;
  browser: { close(): Promise<void> };
  guest: { snapshot(): Promise<string>; stop(): Promise<void> };
}
// Stop an idle temporary task and publish its profile for the same task.
// Only the coordinator decides that the task is idle. It supplies the lease
// of the browser run and the guest operations. snapshot captures the stopped
// browser's disk while the guest manager is alive. stop resolves only after
// confirmed guest shutdown and must settle within its own time limit.
export async function saveIdle<Saved>(idle: Idle<Saved>) {
  const { task, scope, revision, lease, browser, guest } = idle;
  let stopping: Promise<void> | undefined;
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
    await stop().catch((error) => {
      throw new Error("Unconfirmed guest shutdown", { cause: error });
    });
    // The guest has stopped, so no operation may run. The caller must end the
    // task before it admits anything else.
    if (!ended) throw new Error("Unended temporary task");
  }

  let saving: number;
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

  const lost = Promise.withResolvers<never>();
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
  } catch (error) {
    await abandon();
    throw new Error("Unsaved temporary profile", { cause: error });
  } finally {
    lease.removeEventListener("abort", revoke);
  }
}
