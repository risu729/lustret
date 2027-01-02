# Idle recovery with a real Chrome process

Run the [temporary task coordinator](../../../../runtime/temporary-task.mjs) and
[guest supervisor](https://github.com/risu729/lustret/blob/9a8f34503e1d347b23789d6e34069ec6aae904f0/guest/supervisor/main.go)
with a disposable SQLite database and a new isolated guest for each Chrome
launch. The test simulates inactivity, time, authorization and the snapshot
store. The browser, supervisor, process signals and SQLite transitions are real.

Run it from a checkout of
[that commit](https://github.com/risu729/lustret/tree/9a8f34503e1d347b23789d6e34069ec6aae904f0/docs/research/fixtures/idle).
The supervisor has since gained a screen, a relay and a proxy, which this
launcher does not supply. The [task session's trial](../session/README.md)
covers an idle stop and the restored profile with the current one.

## Reproduce on Linux

Use an unprivileged user on Linux amd64 with nested user namespaces,
bubblewrap, Python 3.11 or newer at `/usr/bin/python3`, GNU coreutils and
the shared libraries for the [pinned Chrome](../../../../guest/chrome.lock).
Use the Go and Node versions of that commit. Supply the directory containing
the installed Chrome binary and its resources. The launcher mounts it
read-only and hides the extension directory.

From the repository root, check isolation and versions first. Then repeat
without `check` to build the supervisor offline and run all cases.

```sh
mise install --locked
mise exec -- bash docs/research/fixtures/idle/run.sh /opt/google/chrome check
mise exec -- bash docs/research/fixtures/idle/run.sh /opt/google/chrome
```

Keep the browser sandbox enabled. The launcher stops if it cannot create the
required namespaces. The outer controller and each nested guest have separate
network, PID, IPC, UTS and user namespaces. The
[isolation checks](../../../../guest/trial/trial.py) require loopback alone, no
IPv4 routes and disposable writable mounts. Only the current home is shared
writable between the controller and that guest. The browser has no access to the
controller's SQLite files or saved profile copies. All writable browser state,
build files and copies disappear with the temporary mounts.

## What to look for

The [driver](control.mjs) sets `browser.show_home_button` in a fresh
profile and checks it on disk after a clean restart. The only operation
observes the Chrome lock and absence of a debugging port file. Use a
new operation ID to resume. A poll or duplicate receipt must never
extend the deadline or launch a guest.

- One task can resume after a clean idle stop one millisecond before
  24 hours. Admission consumes the pointer and starts a new interval.
  The marker survives a clean exit on the restored copy.
- A different task gets a fresh profile. A different task, owner or
  authorization generation cannot use the first task's database.
  Explicit end prevents a save even if Chrome then exits cleanly.
- At exactly 24 hours, admission fails. Reopening SQLite and moving the
  test clock back cannot recover the handle or next operation ID.
- EOF during shutdown prevents saving even if the exit preference says
  `Normal`. A SIGTERM before dispatch cancels the accepted restore.
  After dispatch it leaves the site outcome unknown. The harness ends
  both tasks and checks that late callbacks cannot rescue them.
- Expiry and revocation each prevent a staged copy from being published.

Expect nine launches, six clean closes, one EOF and two signals. The
controller stages five copies but publishes only three handles. The
`restored` count of two includes a restore interrupted before dispatch.
One restored copy reaches active use. See the
[measurement and limits](../../persistence.md#temporary-profile-resumption).
