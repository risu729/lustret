# Replaying Chrome delivery trials

Use a disposable Debian 13 amd64 machine as an unprivileged user. Install
Chrome's shared libraries, Bash, coreutils, OpenSSL, Python 3.13 and bubblewrap
with unprivileged user namespaces. The trials use Chrome's own sandbox. They
require no display, cloud access or sign-in.

## Prepare the inputs

Verify the three [test inputs](../../delivery-controls.md#test-inputs)
before extracting them. The following commands assume that `inputs` names
a directory containing the verified packages and that this directory
contains the scripts. The working copy uses only the executable, extension
and Chrome distribution files. Never point the runner at a personal profile.

```bash
set -eu
: "${inputs:?Set inputs to the directory of verified release artifacts}"
scratch=$(mktemp -d)
dpkg-deb -x "$inputs/google-chrome-stable_159.0.8154.112-1_amd64.deb" "$scratch/chrome"
chrome="$scratch/chrome/opt/google/chrome"
mkdir -p "$chrome/extensions"
unzip -q "$inputs/browse-extension-0.5.1.zip" -d "$scratch/extension"
tar -xOf "$inputs/browse-linux-x64-0.5.1.tgz" package/bin/browse >"$scratch/browse"
chmod 700 "$scratch/browse"
```

## Run the series

From this directory in the same shell, run the commands below. Each
invocation has a 75-second bound and emits one JSON line per observation.
Keep trials serial. Compare the initial series with a second independent
series for the same-key update experiment.

```bash
for trial in 1 2 3; do
  ./isolated.sh "$chrome" pair "$scratch"
  ./isolated.sh "$chrome" rotate
  ./isolated.sh "$chrome" probe
done
for series in initial repeat; do
  for trial in 1 2 3 4 5; do
    ./isolated.sh "$chrome" reload
    ./isolated.sh "$chrome" passive
  done
done
```

- `pair` signs browse with a fresh key and removes it before starting
  Chrome. Confirm a new ID per trial, then a connection with the same ID
  after restarting Chrome and the relay without another pairing.
- `rotate` compares three copies of a cleanly closed profile. Check the
  old and new extension markers, page accessibility, events, persistent
  cookie and local storage independently.
- `probe` launches two synthetic extensions together. Each must reach the
  local echo host only on the launch where its origin is listed.
- `reload` and `passive` compare update visibility with and without a
  listener. A blank version means the expected version and markers were
  absent at the five-second observation deadline. The `ms` measurement
  includes browser startup. Keep the final clean restart separate.

[The runner](isolated.sh) binds the inputs and scripts read-only. It clears the
environment, starts a separate network namespace with only loopback and creates
private temporary filesystems for the profiles, keys, relay state and
installation records. [The harness](../../../../guest/trial/trial.py) checks
isolation before starting Chrome and requires normal shutdown. Discard the
extracted inputs when finished. Keep release binaries and raw test output out of
Git.

See the
[recorded results and limitations](../../delivery-controls.md#installing-and-replacing-extensions).
