# Offline verification of a managed Pateat release

[verifyManaged](verify.mjs) checks local bytes against the
[managed release design](../docs/research/lustret-pateat.md). Run
`node --test managed/verify.test.mjs` on Linux with Node 26 and Python
3.11 or newer at `/usr/bin/python3`. The tests use synthetic releases.

Pass `verifyManaged({ pin, checksums, zip, crx })` two strings and two
Buffers. The proposed combined release contract requires the following.

- `pin` contains one LF-terminated line
  `risu729/pateat vX.Y.Z <sha256>` for the managed CRX. Each version part
  is a canonical decimal integer from 0 through 65535. At least one is
  nonzero.
- `checksums` is the complete SHA256SUMS with one LF-terminated line
  each for `pateat-X.Y.Z-chrome.zip` and `pateat-X.Y.Z-managed.crx` in
  either order. Use 64 lowercase hex digits and two spaces before the name.
- Both files must match their hashes. Only the managed CRX gets internal
  inspection. It must fit in 25 MiB and have the single RSA-2048 CRX3
  proof emitted by the local Chrome packer. Node verifies the signature
  over the signed header and archive and checks the ID against the key.
- [The Python helper](manifest.py) reads the signed ZIP from stdin
  without extracting files. It checks CRCs, paths, duplicate JSON keys,
  version and the exact MV3 permissions and hosts. It limits static
  injection to the allowed host patterns and flags across all scripts.
  Limits are 1,024 entries, 512 characters per path,
  128 MiB combined uncompressed data and a 64 KiB manifest.

The call returns a frozen `{ version, id, sha256 }` or throws. A fresh
signing key cannot establish publisher identity. This check provides no
proof of source revision, release provenance or final browser compatibility.
It does not fetch, publish, install or activate a release.

## Evidence and release checks

On December 21, 2026, three offline trials used Chrome Stable
159.0.8154.112 on Linux and the Pateat packer. Each trial signed a copy of
a regular WXT build with five content scripts. For the fixture, remove
the fixed manifest key, add `nativeMessaging` and set the version to
`0.1.0`. The regular ZIP was 5,104,498 bytes. All three 5,134,473-byte
CRXs matched their pins and signatures, with a distinct ID and digest
each time. No keys or profiles remained after the trials.

The fixture exercises the packaging contract only. Before accepting
a release, check the actual managed build, its background entry point and
each script's match patterns, frames, timing and execution world. For
example, the aggregate checks cannot tell which script should run on
HTTPS and localhost for passkeys. Independently verify the build revision
and release provenance, then test installation and startup in Chrome.
