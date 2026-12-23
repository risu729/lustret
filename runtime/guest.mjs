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
