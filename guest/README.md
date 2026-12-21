# Browser image

The [Dockerfile](Dockerfile) builds the Linux x64 browser component.
It includes Google Chrome Stable, CJK fonts, the native browse CLI and
relay, and the matching local Chrome extension. A guest supervisor,
filesystem, profile restore, managed sign-in and deployment are separate
integration work. This component has no entrypoint that starts a session.

## Build and test

Run from the repository root on Linux amd64 with the repository tools
and Docker BuildKit. The unit tests use local fixtures. The image build
needs network access to the release sources. For the isolated image test
use a normal user with Python 3.11 or later, bubblewrap, unprivileged
user namespaces and the shared libraries needed by Chrome on the host.

```sh
node --test guest/*.test.mjs
python3 -B -m unittest discover -s guest -p 'test_*.py'
docker build --platform linux/amd64 --pull --no-cache -t lustret-browser:test guest
docker run --rm --network none lustret-browser:test browse --version
docker run --rm --network none lustret-browser:test /opt/google/chrome/chrome --version
bash guest/check-image.sh lustret-browser:test
```

The default user is `guest` (UID 10001). Use the same image for testing
and private use. A clean rebuild checks
current package indexes and creates a fresh browse extension ID.
Do not share the image, any layer containing Chrome or the build cache
through public artifacts. No account or cloud credential is required.

## Verification and updates

- Update the Debian trixie-slim index digest in the Dockerfile. The build
  requires amd64. Debian packages and their dependencies follow Debian's
  signed trixie indexes at build time. A clean build refreshes them.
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
- [Packing](pack.sh) uses Chrome as an unprivileged user in a stage with
  networking disabled and a private temporary filesystem. It derives the
  extension ID from the public key and removes the signing key before exporting
  the CRX, ID and
  [external install descriptor](https://developer.chrome.com/docs/extensions/how-to/distribute/install-extensions#linux).
  Use [the wrapper](browse.sh) for both CLI and relay. It sets that ID before
  each invocation and disables automatic installation of updates. Upstream may
  still check for available versions.

## What the checks cover

The image build checks both executable versions without networking.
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
[shared delivery trial](../docs/research/fixtures/delivery/) in a fresh network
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

### Local verification on 2026-12-21 UTC

A Linux amd64 build used the trixie-slim digest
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

## Licensing

The original build and verification code uses the [MIT License](../LICENSE).
The browse CLI, relay and extension use the
[upstream MIT License](https://github.com/anomalyco/browse/blob/v0.5.1/LICENSE).
The image carries the archive's notice in `/usr/share/doc/browse/LICENSE`.
Google Chrome remains subject to
[Google's terms](https://www.google.com/chrome/terms/).
Debian packages retain their individual notices under `/usr/share/doc`.
