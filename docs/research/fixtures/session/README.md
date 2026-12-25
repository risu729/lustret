# A whole task with real Chrome

Run the [task session](../../../../runtime/session.mjs), the
[script client](../../../../runtime/script.mjs), the
[browser controller](../../../../runtime/browser-run.mjs), the
[container adapter](../../../../runtime/container.mjs) and the
[guest supervisor](../../../../guest/supervisor/) with real Chrome and browse.
The clock and the Container API are [simulated](stand-in.mjs), including the
mount of the task's files. The mount is an empty file system that is always
there, so the trial checks only the order of the calls.

Follow the [input setup](../delivery/README.md#prepare-the-inputs), but with the
browse release that [browse.lock](../../../../guest/browse.lock) names. The lock
has the digest of the extension, and
[the image's setup](../../../../guest/browse.mjs) shows how to verify the native
package. Use an unprivileged user on Linux amd64 with nested user namespaces,
bubblewrap, OpenSSL, Xvfb and Chrome's shared libraries, the repository's Go and
Node versions and its installed packages.

```sh
mise exec -- bash docs/research/fixtures/session/run.sh "$chrome" "$scratch"
```

[The launcher](run.sh) starts a new network namespace with only loopback and
temporary writable mounts. It first copies the supervisor's Go modules, which
`go.sum` verifies, into a temporary directory for the sandbox.
[The setup](guest.sh) packs the extension with a new key and builds the guest
programs offline, as the image does. [The driver](control.mjs) prints one line
per script and `PASS` at the end.

1. Fill in a form and click in the first script. Follow the link in the second.
   The page accepts trusted input only.
2. Return a screenshot. Read that the page is visible and gets animation frames.
   Throw an error. The tab must stay usable.
3. Cancel a script that sends requests. The outcome is unknown and no further
   request may arrive. Browse must report the tab as busy before the cancel and
   as idle after it. The next script uses the same tab.
   Then do the same with a script that closed its first tab and went on in
   another one, while network captures run in both.
4. Pass three minutes without use. No process may remain and the copy must not
   contain the relay's token. An old tab handle is refused. The next script
   finds the page's marker in the restored profile, after a new pairing. The new
   relay refuses the old token.
5. Close the task. Another task finds the marker in the same named profile.
6. Seed two synthetic sites. Click in the first tab, behind the two others.
   Clear one site. Only its tab may close and
   only its data may go, although the page writes again while it closes.
7. Kill the relay during a script. The task must end without reporting the
   operation as completed. No process and no copy of the profile may remain.

See the [results and limitations](../../runtime.md#running-a-whole-task).

## Two tasks and one profile

Add `sharing` to the command to run [the second driver](sharing.mjs) instead. It
shares one browser between two tasks and then copies one saved profile, which
the task session forbids. It prints and checks each
[observation](../../concurrent-tasks.md).

## The owner's view

Add `view` to run [this driver](view.mjs). It acts in the tabs through the
supervisor's own view, without a debugging port: text, a composition, keys and
clicks in a frame of another site, a dialog, a new tab and a moving page. The
agent then goes on and the profile is saved. Last, the owner comes only after
the browser has stopped, and opens the page again. In between, a page takes the
shape of a phone and keeps it in the owner's view.

## The owner in the agent's tab

Add `takeover` to run [the third driver](takeover.mjs). It builds the supervisor
with an extra debugging port on loopback, which the image never has, and plays
the owner with Chrome's screencast and input commands. See the
[results](../../takeover.md).
