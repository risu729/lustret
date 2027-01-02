/** What this side uses of a process in a container. */
type Process = Pick<ExecProcess, "stdin" | "stdout" | "exitCode" | "kill">;
/** Starts processes in a container. */
export interface Executor {
  exec(command: string[], options?: ContainerExecOptions): Promise<Process>;
}
/** A process whose output this side reads. */
export interface Printing extends Process {
  readonly stdout: ReadableStream<Uint8Array>;
}
/** A process whose input and output this side holds. */
export interface Piped extends Printing {
  readonly stdin: WritableStream<Uint8Array>;
}
// The types of the pipes cannot follow from the options of exec. So each call that
// goes through this must ask for the pipes that its type names.
const piped = <Pipes extends Printing = Piped>(process: Promise<Process>) =>
  process as Promise<Pipes>;

// The scheduling policy gives every process the capabilities of root, whatever
// its user. Local Docker gives them only to root. Start as root in both, so that
// setpriv can drop everything. The fixed launcher checks the result before exec.
const launch = (user: number) => [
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
const guest = launch(10001);
const installer = launch(10002);

export function openSupervisor(container: Executor, signal: AbortSignal) {
  signal.throwIfAborted();
  return piped(
    container.exec([...guest, "supervisor"], {
      user: "0:0",
      cwd: "/",
      signal,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    }),
  );
}

export function openInstaller(
  container: Executor,
  mode: "install" | "check",
  args: string[],
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  if (mode !== "install" && mode !== "check") throw new Error("Unknown installer mode");
  return container.exec([...installer, "pateat", mode, ...args], {
    user: "0:0",
    cwd: "/",
    signal,
    stdout: "ignore",
    stderr: "ignore",
    ...(mode === "install" ? { stdin: "pipe" } : {}),
  });
}

// One browse client for one script. It holds no browser state of its own.
export function openBrowse(container: Executor, signal: AbortSignal) {
  signal.throwIfAborted();
  return piped(
    container.exec([...guest, "browse"], {
      user: "0:0",
      cwd: "/",
      signal,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    }),
  );
}

// The screen of the browser for its owner, on the port of desk.ts. look is the
// password of a page that cannot act. Everything in the guest can read arguments, so
// both go through its input.
export async function openScreen(
  container: Executor,
  { act, look }: { act: string; look: string },
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const screen = await container.exec([...guest, "desk"], {
    user: "0:0",
    cwd: "/",
    signal,
    stdin: "pipe",
    stdout: "ignore",
    stderr: "ignore",
  });
  if (!screen.stdin) throw new Error("Unavailable input");
  // A process that ends before it has read them tells so with its exit code.
  const input = screen.stdin.getWriter();
  input.write(new TextEncoder().encode(`${act}\n${look}\n`)).catch(() => {});
  input.close().catch(() => {});
  return screen;
}

// Carries the files of the task. It takes one order and ends with its input.
export function openFiles(container: Executor, signal: AbortSignal) {
  signal.throwIfAborted();
  return piped(
    container.exec([...guest, "files"], {
      user: "0:0",
      cwd: "/",
      signal,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    }),
  );
}

// Chrome's profile, on its way from one image to another. The older image may
// lack a program of this one, so use only what every Debian has. A lock means
// that Chrome did not close the profile.
const profile = "/home/guest/profile";
// Chrome fills these again by itself. They grow with use, and the copy has little
// time. No login or site data is in them.
const caches = ["./Default/Cache", "./Default/Code Cache"];
const without = caches.map((path) => `--exclude='${path}'`).join(" ");
const pruned = caches.map((path) => `-path '${path}'`).join(" -o ");
const lists = (directory: string) =>
  String.raw`cd ${directory}; export LC_ALL=C; find . \( ${pruned} \) -prune -o ! -type s ` +
  String.raw`\( -type d -printf '%P %y %m\0' -o -printf '%P %y %m %s %l\0' \) | sort -z | sha256sum`;
// Cloudflare seems to fetch a file of a started copy only when something reads it, and
// tar reads one after the other. So read many at once, ahead of tar. Whatever goes
// wrong there, tar still reads every file itself.
const ahead =
  String.raw`(find . \( ${pruned} \) -prune -o -type f -print0 | ` +
  "xargs -0 -r -n 8 -P 64 cat) </dev/null >/dev/null 2>&1 &";
// The archive crosses the network in parts, and both sides keep it as a file.
const archive = `${profile}.tar`;
const packing = `tar --format=posix --numeric-owner --anchored --no-wildcards ${without}`;
/** A part of the archive, with its first byte and its size. */
export interface Part {
  from: number;
  size: number;
}
const steps = {
  // Prints the size of the archive in bytes.
  pack: `cd ${profile}; [ ! -L SingletonLock ]; ${ahead} ${packing} -cf ${archive} .; stat -c %s ${archive}`,
  send: ({ from, size }: Part) =>
    `exec dd if=${archive} bs=1M iflag=skip_bytes,count_bytes skip=${from} count=${size} status=none`,
  list: lists(profile),
  make: `exec mkdir -m 700 ${profile}.new`,
  receive: ({ from }: Part) => `exec cat >${archive}.${from}`,
  // A stream that was cut can look complete, so compare the sizes. Without -i tar can
  // exit at the archive's end marker, before cat has written all. Without -B a short
  // read of the pipe is an error. tar has to be the process itself, so that a kill
  // ends it.
  unpack: (parts: Part[]) => {
    const names = parts.map(({ from }) => `${archive}.${from}`).join(" ");
    const sizes = parts.map(({ size }) => size).join(" ");
    return (
      `[ "$(echo $(stat -c %s ${names}))" = "${sizes}" ]; ` +
      `exec tar -C ${profile}.new --numeric-owner -iBxpf <(cat ${names})`
    );
  },
  "list-new": lists(`${profile}.new`),
  // Nothing is there in a fresh Container. mv must not move into it. The size in
  // MiB is only for the log, so it may be missing.
  keep: `rm -f ${archive}.*; mv -T ${profile}.new ${profile}; du -sm ${profile} | cut -f1 || true`,
  discard: `exec rm -rf ${profile}.new ${archive}.*`,
};

export type Step = keyof typeof steps;
// of is a part of the archive for send and receive, or all parts for unpack. Only
// receive has an input.
export function openProfile<Name extends Step>(
  container: Executor,
  step: Name,
  signal: AbortSignal,
  of?: Part | Part[],
) {
  signal.throwIfAborted();
  const make = steps[step];
  const commands = typeof make === "string" ? make : (make as (given: typeof of) => string)(of);
  const script = `set -euo pipefail; ${commands}`;
  return piped<Name extends "receive" ? Piped : Printing>(
    container.exec([...launch(10001).slice(0, -1), "/bin/bash", "-c", script], {
      user: "0:0",
      cwd: "/",
      signal,
      ...(step === "receive" && { stdin: "pipe" }),
      stdout: "pipe",
      stderr: "ignore",
    }),
  );
}

// A line for each new peak of the memory in use, until its input ends. See
// guest/supervisor/src/memory.rs. It has a user of its own, so that nothing beside
// Chrome can change what it reports.
export function openMemory(container: Executor, signal: AbortSignal) {
  signal.throwIfAborted();
  return piped(
    container.exec([...launch(10004), "memory"], {
      user: "0:0",
      cwd: "/",
      signal,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    }),
  );
}
