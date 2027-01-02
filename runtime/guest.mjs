// The scheduling policy gives every process the capabilities of root, whatever
// its user. Local Docker gives them only to root. Start as root in both, so that
// setpriv can drop everything. The fixed launcher checks the result before exec.
const launch = (user) => [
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

export function openSupervisor(container, signal) {
  signal.throwIfAborted();
  return container.exec([...guest, "supervisor"], {
    user: "0:0",
    cwd: "/",
    signal,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
}

export function openInstaller(container, mode, args, signal) {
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
export function openBrowse(container, signal) {
  signal.throwIfAborted();
  return container.exec([...guest, "browse"], {
    user: "0:0",
    cwd: "/",
    signal,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
}

// The screen of the browser for its owner, on the port of desk.mjs. look is the
// password of a page that cannot act. Everything in the guest can read arguments, so
// both go through its input.
export async function openScreen(container, { act, look }, signal) {
  signal.throwIfAborted();
  const screen = await container.exec([...guest, "desk"], {
    user: "0:0",
    cwd: "/",
    signal,
    stdin: "pipe",
    stdout: "ignore",
    stderr: "ignore",
  });
  // A process that ends before it has read them tells so with its exit code.
  const input = screen.stdin.getWriter();
  input.write(new TextEncoder().encode(`${act}\n${look}\n`)).catch(() => {});
  input.close().catch(() => {});
  return screen;
}

// The mount needs root until it has opened /dev/fuse. It then changes to a user
// of its own, so that nothing beside Chrome can stop or read it. It holds no
// real storage key: the runtime answers on this name, for this task only.
// Only a client adds files to in/, and they must show up soon. Only this mount
// writes below out/, so what it knows stays true. browse looks for a new file
// about ten times around every write, and each time costs two calls otherwise.
export const directories = { in: "1s", out: "24h" };
const mount = (name) => [
  "/usr/bin/setpriv",
  "--clear-groups",
  "--",
  "/usr/bin/env",
  "-i",
  "HOME=/nonexistent",
  "AWS_ACCESS_KEY_ID=none",
  "AWS_SECRET_ACCESS_KEY=none",
  "AWS_EC2_METADATA_DISABLED=true",
  "/usr/local/bin/tigrisfs",
  "-f",
  "--endpoint=http://files.lustret.internal",
  "--region=auto",
  "--no-detect",
  "--no-expire-multipart",
  "--list-type=2",
  "--no-checksum",
  "--no-100-continue",
  "--no-specials",
  "--disable-xattr",
  // Stream a download while Chrome writes it. A rename copies up to 5 GB at
  // once.
  "--part-sizes=8:10000",
  "--multipart-copy-threshold=5000",
  "--memory-limit=256",
  `--stat-cache-ttl=${directories[name]}`,
  "--file-mode=0600",
  "--dir-mode=0700",
  "--uid=10001",
  "--gid=10001",
  "--setuid=10003",
  "--setgid=10003",
  "-o",
  "allow_other,default_permissions,nosuid,nodev,noexec",
  `files:${name}`,
  `/files/${name}`,
];

const quiet = { user: "0:0", cwd: "/", stdout: "ignore", stderr: "ignore" };

export function openMount(container, name, signal) {
  signal.throwIfAborted();
  return container.exec(mount(name), { ...quiet, signal });
}

// The mount then writes what is left and exits.
export function openUnmount(container, name, signal, options) {
  signal.throwIfAborted();
  return container.exec(["/usr/bin/umount", ...options, `/files/${name}`], { ...quiet, signal });
}

// Ends every mount. Every call that waits for one then fails at once. The end of an exec's
// signal did not stop the mount in a local trial.
export function openMountKill(container, signal) {
  signal.throwIfAborted();
  return container.exec(["/usr/bin/pkill", "-KILL", "-x", "tigrisfs"], { ...quiet, signal });
}

// Ends with 1 if the directory has no mount. The mount itself is not asked.
export function openFind(container, name, signal) {
  signal.throwIfAborted();
  const argv = ["/usr/bin/grep", "-qF", ` /files/${name} `, "/proc/self/mounts"];
  return container.exec(argv, { ...quiet, signal });
}

// Look for a name that no mount has. It ends as soon as the mount answers.
export function openLook(container, name, signal) {
  signal.throwIfAborted();
  const path = `/files/${name}/.${crypto.randomUUID()}`;
  return container.exec(["/usr/bin/stat", path], { ...quiet, signal });
}

export function openReport(container, signal) {
  signal.throwIfAborted();
  return container.exec([...guest, "files"], { ...quiet, stdout: "pipe", signal });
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
const lists = (directory) =>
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
const steps = {
  // Prints the size of the archive in bytes.
  pack: `cd ${profile}; [ ! -L SingletonLock ]; ${ahead} ${packing} -cf ${archive} .; stat -c %s ${archive}`,
  send: ({ from, size }) =>
    `exec dd if=${archive} bs=1M iflag=skip_bytes,count_bytes skip=${from} count=${size} status=none`,
  list: lists(profile),
  make: `exec mkdir -m 700 ${profile}.new`,
  receive: ({ from }) => `exec cat >${archive}.${from}`,
  // A stream that was cut can look complete, so compare the sizes. Without -i tar can
  // exit at the archive's end marker, before cat has written all. Without -B a short
  // read of the pipe is an error. tar has to be the process itself, so that a kill
  // ends it.
  unpack: (parts) => {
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

// of is a part of the archive, or all parts for unpack.
export function openProfile(container, step, signal, of) {
  signal.throwIfAborted();
  const commands = typeof steps[step] === "function" ? steps[step](of) : steps[step];
  const script = `set -euo pipefail; ${commands}`;
  return container.exec([...launch(10001).slice(0, -1), "/bin/bash", "-c", script], {
    user: "0:0",
    cwd: "/",
    signal,
    stdin: step === "receive" ? "pipe" : undefined,
    stdout: "pipe",
    stderr: "ignore",
  });
}

// A line for each new peak of the memory in use, in steps of 16 MiB: what programs
// need, the same with the files that Linux keeps in memory while there is room, all
// there is, and how many processes Linux has killed for want of memory. That number
// is -1 if the kernel does not tell. bash waits in read, which also ends it with its
// input, so nothing else has to start every second.
const watching = String.raw`
export LC_ALL=C
used=0 filled=0 killed=-1 last=
while :; do
  while read -r name value _; do
    case $name in
      MemTotal:) total=$value ;;
      MemFree:) free=$value ;;
      MemAvailable:) available=$value; break ;;
    esac
  done </proc/meminfo
  while read -r name value; do
    if [[ $name == oom_kill ]]; then killed=$value; break; fi
  done </proc/vmstat
  (( used = total - available > used ? total - available : used ))
  (( filled = total - free > filled ? total - free : filled ))
  line="$(( used / 16384 * 16 )) $(( filled / 16384 * 16 )) $(( total / 1024 )) $killed"
  if [[ $line != "$last" ]]; then echo "$line"; last=$line; fi
  read -rt 1
  (( $? > 128 )) || exit 0
done`;

export function openMemory(container, signal) {
  signal.throwIfAborted();
  // A user of its own, so that nothing beside Chrome can change what it reports.
  return container.exec([...launch(10004).slice(0, -1), "/bin/bash", "-c", watching], {
    user: "0:0",
    cwd: "/",
    signal,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
}
