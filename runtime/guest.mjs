// The scheduling policy can retain Linux capabilities with a non-root
// UID. The fixed launcher verifies the post-setpriv state before exec.
const launch = [
  "/usr/bin/setpriv",
  "--clear-groups",
  "--bounding-set=-all",
  "--inh-caps=-all",
  "--ambient-caps=-all",
  "--no-new-privs",
  "--",
  "/opt/lustret/role",
];

export function openSupervisor(container, signal) {
  signal.throwIfAborted();
  return container.exec([...launch, "supervisor"], {
    user: "10001:10001",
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
  return container.exec([...launch, "pateat", mode, ...args], {
    user: "10002:10002",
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
  return container.exec([...launch, "browse"], {
    user: "10001:10001",
    cwd: "/",
    signal,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
}
