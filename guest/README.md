# Browser image

The [Dockerfile](Dockerfile) builds the Linux x64 browser component. It includes
Google Chrome Stable, Xvfb, a D-Bus daemon, CJK fonts, the native browse CLI and
relay, the matching local Chrome extension, the TigrisFS binary and
[Selkies](https://github.com/selkies-project/selkies). The
[process supervisor](supervisor/src/main.rs) can start and close one browser
with its relay. The image has no automatic session entrypoint. The managed CRX
is supplied at launch.

## Running a guest command

The [private launcher](../runtime/guest.mjs) fixes the executable, working
directory, role and streams for each Container exec. Chrome's supervisor and the
browse client use UID and GID 10001. The installer uses 10002. The
[file mount](../docs/research/lustret-files.md#the-file-mount) starts as root,
because it opens `/dev/fuse`, and then changes to 10003. The memory watcher
uses 10004. All participating processes stay inside a single trusted guest.

With Durable Object scheduling, the
[Container exec API](https://developers.cloudflare.com/containers/api/durable-object-container/#exec)
gives every process the capabilities of root, whatever its user. Local Docker
gives them only to root. Each exec therefore starts
[setpriv](https://manpages.debian.org/trixie/util-linux/setpriv.1.en.html)
as root, which switches to the role's UID and GID, clears supplementary groups,
removes bounding, inheritable and ambient capabilities and forbids new
privileges before it starts the command.
The [role check](supervisor/src/bin/role.rs) reads its own Linux status
and requires all four UID and GID values to match the selected role,
empty supplementary groups, five empty capability sets and
`NoNewPrivs=1`. It then replaces itself with the fixed program, or
watches the memory itself. Both it and the installer validate the
[installer arguments](supervisor/src/receipt.rs).

Exit 2 from the role check or a failure in setpriv blocks launch. Never
retry without restrictions or as root. The image build changes users and
drops privileges in the same step. It checks the installer with a dummy
package, verifies that the supervisor refuses a deliberately locked
profile, and tests wrong combinations of role and user. Repeat in a real
Container before deployment. It must permit the privilege reductions,
including clearing groups and bounding capabilities. Check the browser
sandbox, relay, mounts, file descriptors and all child processes separately.

## Installing managed Pateat

While Chrome is stopped, call
[`prepareManaged`](../runtime/managed-package.mjs). Its
[`openInstaller`](../runtime/guest.mjs) call always goes through
`setpriv` and `role pateat` to start the
[installer](supervisor/src/bin/pateat/main.rs) as UID and GID 10002.
Under an exclusive launch lease the controller passes
`check` or `install`, the version, extension ID, SHA-256 and byte count
from the [verified release](../managed/README.md). These arguments
cannot select a directory, URL or command.

- The image supplies browse in `/opt/google/chrome/extensions`. The
  installer owns `/usr/share/google-chrome/extensions` and
  `/var/lib/lustret/pateat`. Neither belongs in the saved browser profile.
  The build tests access as the guest and installer, exercises both
  commands with one dummy byte and removes that pair in the same step.
  The [layer check](layers.py) rejects leftover files in either directory,
  even when a later layer removes them.
- `check` returns 0 for the exact pair, 3 for empty directories or a
  consistent other release with a different ID, version and digest.
  Treat any other result as a launch failure. Each release uses its own
  key. Only the controller can authorize a rollback.
- `install` locks the descriptor directory, checks the prior state again
  and reads stdin. It stages the checked bytes and the descriptor before
  publishing either file, removes the previous pair and verifies the
  result. Publication spans two directories. A crash can leave a partial
  installation. Discard that guest without trying to repair it in place.

## Starting and closing Chrome

Use [`openSupervisor`](../runtime/guest.mjs) to start the supervisor through
`setpriv` and `role supervisor` as the guest user with private stdin and stdout.
Start only when the controller owns the lease and has installed the approved
extensions, set up isolated storage and blocked site traffic pending
authorization. The supervisor uses the fixed directory `/home/guest/profile`. It
rejects a symlink, an unexpected owner, group or other permissions, Chrome locks
and a debugging port file. It never removes such files. The controller must
ensure exclusive ownership before launch.

The supervisor first starts Xvfb with one [screen](supervisor/src/helper.rs) of
1920 by 1080 and a D-Bus [session bus](bus.conf). The screen is always `:0`,
because Selkies looks for it there. If another server has that number, the start
fails. The supervisor then writes `screen` on a line and waits for the line
`open`. Chrome starts after that with a window of
the size of the screen. A headless Chrome calls itself HeadlessChrome to every
site. Pages see the time zone Asia/Tokyo and the languages `en-US,en,ja-JP,ja`.
A flag denies
permission prompts, as a headless Chrome does. The [policies](policies.json)
switch off printing, the translation, the saving of passwords and passkeys and
the question before a site over plain HTTP. `print()` never returns without the
first one, and a script cannot answer the last one.
Another flag, meant for benchmarks, keeps Chrome from
[downloading models](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/components/optimization_guide/core/delivery/prediction_model_download_manager.cc)
for features of its own. Chrome puts every download where the supervisor told it
to, so a model of 33 MB appeared among the files of a task. A third flag
switches off the [back/forward cache](https://web.dev/articles/bfcache), so
going back loads the page again. With it, a tab kept the pages that it had left
[in memory](../docs/research/lustret.md#load-and-cost-checks).

Before `open` the controller starts Selkies, which takes over Chrome's file
dialogs on the bus. Chrome looks for that only when it starts. Without Selkies a
click on a file field opens a dialog that no script can close. A request for a
passkey or for sharing the screen still waits, in a headless Chrome too, until
the tab goes elsewhere. The supervisor stops the bus and Xvfb before it confirms
a close. Chrome with a window ends when its last tab closes, so the first, blank
tab stays open.

1. Expect `started` on the second line after Chrome reports its pinned version
   and the [relay](supervisor/src/relay.rs) has paired the packaged extension.
   Each run gets a new relay token in `/tmp/lustret-browse`. The supervisor
   refuses to start if that directory exists and deletes it before it confirms a
   close. The extension keeps its own old pairing in the profile. A new relay
   does not know it. The private pipe carries fixed commands for the version,
   the extension's own pages, a site reset and the close. No caller can supply
   flags, URLs or debugging commands. Losing the relay ends the run. Chrome
   sends site traffic to the supervisor's
   [HTTP proxy](supervisor/src/network.rs), which works only with the
   controller's [site relay](../docs/research/lustret-files.md#the-site-relay).
2. Run one [`openBrowse`](../runtime/guest.mjs) client per script through
   `role browse`. It speaks MCP on its standard streams and offers `execute`,
   `status` and `tabs`. The role refuses to start it without a running relay.
3. Between scripts, `clear <id> <domain>` followed by LF
   [deletes one site's data](supervisor/src/reset.rs). The supervisor closes the
   site's tabs, opens Chrome's own site settings page in a tab of its own and
   makes the [same calls](supervisor/src/reset.js) as its delete button. It
   answers `cleared <id>` once that page would show no data of the site any
   more. It answers `failed <id>` if a tab stays open, if Chrome splits the
   domain into several sites, if data remains after 20 seconds, if the settings
   page does not load or its script gives up, or if that page crashes or the
   owner closes it. Then the browser goes on. Any other result ends the run.
4. Beside Chrome, `role desk` runs
   [Selkies](../docs/research/takeover.md#the-whole-screen-with-selkies) on port
   8082. It reads two passwords from its input, each on a line. The first one is
   for the owner who acts, the second one for a page that only watches.
   Chrome and the scripts run as the same user, but can read them neither
   from the arguments nor from the environment of Selkies. It needs the X
   server and the bus of the supervisor, and keeps what the owner chose
   for a page in a directory of its own in `/tmp` until the browser
   closes.
5. For the whole life of the Container `role memory` runs as a user of its own.
   It writes a line for each [new peak](supervisor/src/memory.rs) of the memory
   in use, and when Linux has killed a program, and ends with its input.
6. Drain the task, then write `close <id>` followed by LF to stdin. Use a new
   lowercase UUID for every request. The supervisor checks the reply, process
   exit, pipe EOF and absence of locks. It then deletes the guest's own files in
   `/tmp`, where scripts can write. It tries again for three seconds if a
   program that is ending still writes there. Startup, pairing and shutdown each
   have a 15-second bound. The controller allows 30 seconds for the whole close.
   Its caller bounds startup through the lease.
7. Require `closed <id>` with the same ID as the last line of output
   **and** exit code zero. Output from before this request cannot name its
   ID. The [browser controller](../runtime/browser-run.mjs) enforces this.
   Lost input before the command triggers an attempted close and a failure.
   A signal, timeout or abnormal exit cannot authorize saving. Discard the
   guest on failure and keep its [named profile](../runtime/browsers.mjs) until
   shutdown is confirmed. Successful Chrome exit alone says nothing about
   remaining guest processes, mounts or the contents of a snapshot.

The [tests](supervisor/src/supervise.rs) use synthetic children. In a
loopback-only Linux trial on 2026-12-21 UTC, Chrome Stable 159.0.8154.112
started five times on one disposable profile. All three requested closes
returned both lines and status zero. EOF and invalid input returned status
one without a close acknowledgment. All five runs rejected a competing
start and left a normal exit preference and no singleton links. This trial
used the local Chrome package and an earlier supervisor written in Go. It did
not create a Cloudflare guest or test a live account. Both the
[installed image test](installed.py) and the
[session fixture](../docs/research/fixtures/session/README.md)
exercise browser behavior directly. They do not verify the privileges
of a real Container exec.

## Build and test

Run from the repository root on Linux amd64 with the repository tools
and Docker BuildKit. The unit tests use local fixtures. The image build
needs network access to the release sources. For the isolated image test
use a normal user with Python 3.11 or later, bubblewrap, unprivileged
user namespaces, and Xvfb and the shared libraries needed by Chrome on the host.

```sh
cargo test --locked --manifest-path guest/supervisor/Cargo.toml
node --test guest/*.test.mjs
python3 -B -m unittest discover -s guest -p 'test_*.py'
docker build --platform linux/amd64 --pull --no-cache -t lustret-browser:test guest
docker run --rm --network none lustret-browser:test browse --version
docker run --rm --network none lustret-browser:test /opt/google/chrome/chrome --version
docker run --rm --network none lustret-browser:test tigrisfs --version
bash guest/check-image.sh lustret-browser:test
```

The default user is `guest` (UID 10001). Use the same image for testing
and private use. A clean rebuild checks current package indexes and creates
a fresh browse extension ID.
Do not share the image, any layer containing Chrome or the build cache
through public artifacts. No account or cloud credential is required.

## Verification and updates

- Update the Debian trixie-slim index digest in the Dockerfile. The build
  requires amd64. [The install script](install-debian.sh) uses
  [APT](debian.sh) to upgrade inherited packages before installing Chrome
  and its dependencies. A final simulation
  must find no outstanding upgrades against the same signed indexes.
  The download runs up to three times, because APT gives up on a file if the
  connection breaks right after its last byte, whatever `Acquire::Retries` says.
  This digest alone cannot reproduce the installed package set.
- [chrome.lock](chrome.lock) selects an exact Debian version, including
  the revision. [The download stage](chrome.sh) restricts APT to Google's
  amd64 stable repository and
  [Linux signing fingerprint](https://www.google.com/linuxrepositories/).
  APT verifies the signed release, index and package digest. The stage
  checks the package identity before the Debian installation stage gets
  the verified file. A withdrawn version stops the build.
- [browse.lock](browse.lock) pins the
  [browse release](https://github.com/anomalyco/browse/releases) and SHA-256 of
  its `browse-extension-<version>.zip`. Change them together. The native archive
  uses the same version from the
  [Linux x64 package](https://registry.npmjs.org/@opencode%2fbrowse-linux-x64).
  [Preparation](prepare.mjs) checks the archive digests, the
  [npm registry signature](https://docs.npmjs.com/about-registry-signatures/),
  platform, extension version and permission surface. A new signing key or
  expiry requires review of the
  [registry key list](https://registry.npmjs.org/-/npm/v1/keys) and
  [public key pin](browse.mjs). No package install script runs.
- [selkies.lock](selkies.lock) pins the
  [Selkies release](https://github.com/selkies-project/selkies/releases) and the
  SHA-256 of its Linux x64 wheel, from which [selkies.sh](selkies.sh) takes the
  one program and its license (MPL-2.0). The build of the Worker takes
  the files of Selkies' page [out of the same wheel](../mcp/desk-files.mjs), so
  both always have one version.
- [Packing](pack.sh) uses Chrome as an unprivileged user in a stage with
  networking disabled and a private temporary filesystem. It derives the
  extension ID from the public key and removes the signing key before exporting
  the CRX, ID and
  [external install descriptor](https://developer.chrome.com/docs/extensions/how-to/distribute/install-extensions#linux).
  Use [the wrapper](browse.sh) for both CLI and relay. It sets that ID before
  each invocation and disables automatic installation of updates. Upstream may
  still check for available versions.

### Check Debian updates independently

Run the [update check](check-updates.sh) against a trusted local image.
It resolves the reference once and runs APT by image ID as UID 10001 with
a read-only root filesystem and disposable lists. It needs network access
to Debian. It never pulls an image, starts Chrome or installs packages.

```sh
bash guest/check-updates.sh lustret-browser:test
```

On success, `current` means skip the OS rebuild and `updates` means a
clean build is needed, even if the base digest is unchanged. The
[simulation](https://manpages.debian.org/trixie/apt/apt-get.8.en.html)
covers all installed packages, including transitive dependencies. It permits new
dependencies and rejects removals and held upgrades. A nonzero exit is an error
and says nothing about the image. A [release](../docs/deployment.md) then builds
another one. CI runs the same probe after the isolated browser check, using the
same image ID. The build itself requires `current` from the indexes that it
used. If an update lands after that, or another mirror has it already, the probe
reports `updates` for a fresh image. CI accepts that. The probe does not
schedule a build or publish anything.

The runtime build and probe fetch Debian indexes over HTTPS. The
disposable download stage bootstraps `ca-certificates` from the base
image's signed Debian sources. The runtime stage mounts that CA bundle
read-only until Chrome's dependencies supply the final image's own
bundle. The probe requires the latter.

APT verifies
[signed metadata](https://manpages.debian.org/trixie/apt/apt-secure.8.en.html)
for `trixie`, `trixie-updates` and `trixie-security` and enforces each published
`Valid-Until` date. A mirror can still serve an older signed stable Release when
that field is absent. Google packages use the separate Chrome lock and download
step. The probe checks candidates. Package downloads and their digest checks
happen during the build.

## TigrisFS

[The lock](tigrisfs.lock) pairs the release tag and full commit ID.
Update both together. [The build](tigrisfs/build.sh) verifies that the tag
resolves to the pinned commit and downloads the dependencies defined in
the upstream Go module. The offline stage starts with a fresh archive
of that commit, checks the module cache and builds a static Linux amd64
binary with the pinned Go toolchain.

[The patch check](tigrisfs/apply.sh) requires the exact SHA-256 of
[the reviewed change](https://github.com/tigrisdata/tigrisfs/pull/80)
and checks all hunks before applying them. A changed diff, incompatible context
or existing support for the flag stops the build. Review each update against
[the original measurements](../docs/research/delivery-controls.md#tigrisfs-update).
Once upstream supports the behavior, remove the local patch and version suffix
together and keep the wire tests.

Test the standalone stage with BuildKit, independently of Chrome.

```sh
docker build --platform linux/amd64 --target tigrisfs --no-cache --progress=plain guest
```

The build requires a passing result for both named Go tests and all seven cases.
A renamed or skipped case stops the build even if the test process exits
successfully. The upstream tests cover the default, `--no-100-continue` and
explicit false. [The wire test](tigrisfs/wire_test.go) uses the upstream S3
client with anonymous requests and an HTTP/1.1 loopback receiver that withholds
the interim response. It checks the header, first byte delay, body size and
digest on small and large PUTs and a multipart upload. The build leaves the flag
off and [the launcher](../runtime/guest.mjs) sets it. It can send a body before
the server rejects the headers. The tests do not mount FUSE or contact a storage
service.

## What the checks cover

The image build checks all three executable versions without networking.
[The image check](check-image.sh) inspects the actual local image by ID. It
scans every saved layer for private key headers and known signing, relay and
profile paths, including entries deleted by a later layer. It stages only
regular browser files. Ambiguous replacements, duplicate layers, explicit
deletions and symbolic links affecting those files or their ancestors stop the
trial. A Docker
[opaque directory marker](https://github.com/opencontainers/image-spec/blob/v1.1.1/layer.md#opaque-whiteout)
can accompany files added in its own layer. Reject it if it hides an earlier
browser entry, using manifest order even when the layers arrive out of order.
This avoids running a file hidden by a later layer. The check copies the
selected files to a temporary directory and uses the
[shared delivery trial](trial/) in a fresh network
namespace. The host provides the libraries. Chrome and the relay use the image's
executables, wrapper, CRX and installation descriptor. The test checks first
pairing and reconnection after a clean restart. Pairing state and the test
profile stay on a private temporary filesystem.

### Hosted image check

On GitHub-hosted Ubuntu 26.04 the nested bubblewrap trial reached Chrome
but failed to initialize its sandbox. On 24.04 bubblewrap failed to set up
loopback. The hosted check requests a transient systemd service with a private
root, network, process tree, IPC and devices. The runner uses sudo only to
ask the service manager to create the unit. The test runs under the runner
UID with no capabilities and no new privileges. It checks the mounts and
loopback isolation before launching Chrome. The local command continues to
use bubblewrap. Both checks keep Chrome's sandbox enabled.

### Local browser verification on 2026-12-21 UTC

Before the TigrisFS change, a Linux amd64 build used the trixie-slim digest
`faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979`,
Google Chrome Stable 159.0.8154.112-1 and browse 0.5.1. The local TLS
proxy required the host CA bundle as a temporary read-only mount in
the two HTTPS download steps. Two builds produced distinct extension
IDs. Docker reported 974,780,329 bytes for the second local image.
The layer scan found no signing key or profile markers across all four
layers. In both cases the isolated test connected with the packaged ID
and protocol 3, then reconnected without another pairing.

Inside a rootless Docker container both version checks passed.
Starting sandboxed Chrome on `about:blank` failed when the kernel
denied namespace creation. A deployment still needs to demonstrate
sandboxed browser startup inside the target runtime.

### Local Debian verification on 2026-12-21 UTC

A separate offline replay used APT 3.0.3 and Debian archive keyring 2025.1
with copies of the three signed Debian indexes from 2026-12-21 UTC.
A synthetic installed database with 72 Debian packages and a Chrome
record returned `current`. Lowering only `libdbus-1-3` from
`1.16.6-0+deb13u1` to `1.16.6-0+deb13u0` returned `updates` from
`trixie-security`. Holding that older library stopped the probe. This
replay exercised the resolver in isolation from Docker. In a separate
loopback HTTPS replay, APT rejected the test server before sending a
request with an unrelated CA bundle. With the matching test bundle,
APT accepted all three signed indexes.

### Local TigrisFS verification on 2026-12-21 UTC

Two builds of `1.2.8-lustret.f4a9141` with Go 1.27.5 in separate
directories produced the same notices and binary, SHA-256
`a42d27623e89fc30a538d3fd45fdd158fc76b38f45aa1b308ee2dd936d0a5809`.
The second build ran with only loopback available. The first body byte
of a 4 MiB PUT arrived after 10.021 seconds by default and 2.619 ms with
the flag. An 8 MiB UploadPart took 2.016 ms to the first byte with the
flag. All payloads matched. The installation check used a temporary
filesystem and confirmed the executable version and notices for all 76
dependency modules. These measurements cover the standalone component.

## Licensing

The original build and verification code uses the [MIT License](../LICENSE).
The browse CLI, relay and extension use the
[upstream MIT License](https://github.com/anomalyco/browse/blob/v0.5.2/LICENSE).
The image carries the archive's notice in `/usr/share/doc/browse/LICENSE`.
Google Chrome remains subject to
[Google's terms](https://www.google.com/chrome/terms/).
Debian packages retain their individual notices under `/usr/share/doc`.
TigrisFS and the upstream change use the
[Apache License 2.0](https://github.com/tigrisdata/tigrisfs/blob/v1.2.8/LICENSE).
`/usr/share/doc/tigrisfs` records the change, the TigrisFS and GeeseFS
notices, the Go license and the licenses of the selected dependency
modules, including replacements.
`/usr/share/doc/lustret/licenses` has those of the supervisor's crates.
