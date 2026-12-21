# Managed extension installation in an isolated browser

Build the [role launcher](../../../../guest/supervisor/cmd/role/main.go)
and [installer](../../../../guest/supervisor/cmd/pateat/main.go) offline.
Use the launcher for every managed package check and installation.
Chrome's local packer signs the synthetic packages with fresh test keys.
Run Chrome with one fixed registration and one managed registration on
a disposable profile. No real Pateat release, browse relay, account,
vault or Cloudflare binding is involved.

## Reproduce on Linux

Use an unprivileged Linux amd64 host with nested user namespaces, bubblewrap,
Python 3.11 or later at `/usr/bin/python3`, util-linux, GNU coreutils,
binutils, OpenSSL, the repository's Go toolchain and Chrome's shared
libraries. The launcher uses `/etc/fonts`, `/etc/ld.so.cache` and these
directories under `/usr/share`: `fonts`, `fontconfig`, `locale`, `mime`,
`X11` and `zoneinfo`.

Supply the verified [pinned Chrome](../../../../guest/chrome.lock) directory
containing the executable, resources and an extension directory. Keep the Chrome
sandbox enabled. No downloads are needed.

From the repository root, run the layout check before the full exercise.

```sh
MISE_OFFLINE=1 MISE_AUTO_INSTALL=0 mise exec -- bash \
  docs/research/fixtures/managed/run.sh /opt/google/chrome check
MISE_OFFLINE=1 MISE_AUTO_INSTALL=0 mise exec -- bash \
  docs/research/fixtures/managed/run.sh /opt/google/chrome
```

The launcher selects one allowed CPU and runs at reduced priority. Set
`TRIAL_CPU` to choose a specific permitted CPU. The controller and every
child have separate user, PID, network, IPC and UTS namespaces. Only
loopback is available. The controller builds in tmpfs, packs each extension
with a distinct key and removes the keys before startup. It keeps the
synthetic CRXs, registration files and browser state on disposable mounts.

Both bubblewrap layers drop all capabilities. The layout check runs
before the full test can pack extensions. The [entry check](entry.py)
requires matching real, effective, saved and filesystem UIDs and GIDs,
no supplementary groups, zero inheritable, permitted, effective, bounding
and ambient capability masks, and `NoNewPrivs=1`. Stop if these conditions
are unavailable. Never relax the checks to complete a trial.

## Checks

The [controller](controller.py) compares each packaged ID with the ID
derived by the [shared fixture](../delivery/trial.py), reads the version
from the manifest and computes the byte length and SHA-256 of the CRX.
The trusted inputs are synthetic. Release provenance and approval still
belong to the caller.

The offline build uses the
[shared receipt parser](../../../../guest/supervisor/internal/receipt/receipt.go)
and disables CGO. Check that neither executable has an ELF interpreter or
dynamic segment. The installer namespace calls `/opt/lustret/role pateat`
followed by the action and receipt arguments. The actual role launcher validates
the process state again before replacing itself with the installer. A launcher
refusal stops the trial.

1. Keep synthetic A in the fixed browse paths. Start with an empty managed
   directory pair. Expect `check` to return 3. Feed B1 into `install`
   on stdin. Require exit 0 and a new `check` result of 0 before launch.
2. On a cache hit require `check` to return 0 without transferring bytes.
   Check that the files, inodes and modification times remain unchanged.
3. Replace B1 with B2 under a different signing ID. Restart once without
   changing the installation. Simulate a controller-approved return to B1.
   The fixed browse files must remain unchanged through every launch.
4. Reject a browse ID collision, a truncated transfer, a changed byte,
   a trailing byte, a remaining temporary hard link and a partial file
   pair. No refusal may trigger a browser launch.

Expect five clean starts and closes. The first two starts must reach A
and B1, the next two A and B2, and the last A and B1 again. The
[synthetic worker](synthetic.py) must answer with its runtime ID, version
and a fresh challenge. The separate install and startup events provide
a readiness signal. The fixture waits up to 15 seconds for events before
the active probes, which have a nominal seven-second budget per identity.
A missed answer during the shorter inactive probe cannot prove that
withdrawn code never ran at startup.

## Limits

The guest command sees UID and GID 10002 and owns two mode 0755 directories.
Chrome sees UID and GID 10001 with read-only mounts of those directories.
The [mounts](child.sh) map a single unprivileged host identity into two
separate user namespaces. Verify ownership and capabilities independently
in the actual image and execution environment. The test begins with
restricted identities. It does not run the image's `setpriv` transition.
The browser probe uses the delivery fixture's private pipe to observe
the workers. It does not test the supervisor branch of the launcher,
authorize login grants or enforce revocation policy for a rollback.
