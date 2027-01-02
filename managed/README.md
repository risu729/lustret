# Offline verification of a managed Pateat release

[verifyManaged](verify.mjs) checks local bytes against the
[managed release design](../docs/research/lustret-pateat.md). Run
`node --test managed/verify.test.mjs` with Node 26. The tests use synthetic
releases.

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
- [archive.mjs](archive.mjs) reads the signed ZIP in memory without writing
  files. It accepts only the plain form that Chrome's packer writes: no
  encryption, comment, extra data or gap, and the same values before a file
  and in the list at the end. It checks the real size and CRC of each file,
  the paths, and that no two paths differ only in case.
- The manifest may have only the fields that managed Pateat uses. The version
  and the exact MV3 permissions, hosts and Content Security Policy are fixed.
  The policy allows the vault's private name. Static injection is limited to
  the allowed host patterns and flags, and every file named in the manifest
  must be in the archive. A release with a new field fails here until the
  field has been reviewed and added.
- Limits are 1,024 entries, 512 characters per path, 128 MiB combined
  uncompressed data and a 64 KiB manifest.

An error says which of these failed, such as
`Invalid managed Pateat release: repeated key`.

The call returns a frozen `{ version, id, sha256, size }` or throws.
`size` is the exact length of the signed CRX in bytes. A fresh
signing key cannot establish publisher identity. This check provides no
proof of source revision, release provenance or final browser compatibility.
It does not fetch, publish, install or activate a release.

## The pinned release

[pateat.lock](pateat.lock) holds the pin. The build of the private Worker and
`mise run check:managed`, a part of the required CI check, run
[fetch.mjs](fetch.mjs). It reads the release from GitHub, requires it to be
published, immutable and without other files, and passes the bytes to
`verifyManaged`. A token in `GITHUB_TOKEN` is optional and goes only to GitHub's
API.

## Before Chrome starts

Keep this receipt and the verified CRX together in one trusted deployment.
The [private launch helper](../runtime/managed-package.mjs) takes that
receipt, an asset binding, the leased guest and a signal for lease loss
or timeout. A receipt from a browser tool, profile or guest is never valid
input. The [shared parser](receipt.mjs) checks only its shape and limits.

1. Call the [guest installer](../guest/README.md#installing-managed-pateat)
   in `check` mode. An exact local match finishes without a fetch.
2. On exit 3, read only `/pateat-managed.crx` from the private binding.
   The synthetic origin `assets.invalid` is local to the binding.
   Require an unencoded, complete 200 response without redirects. Check
   any declared length. Stream at most the verified length to `install`
   and close its input only after matching that length and seeing EOF.
3. Wait for both transfer and successful guest exit. On cancellation or
   any other failure, discard the guest and keep the lease until shutdown
   is confirmed. An interrupted install may have changed the filesystem.

Recheck ownership, compatibility and revocation before starting Chrome.
Check actual extension readiness separately. See the
[local trials](../docs/research/delivery-controls.md#getting-the-managed-crx-to-the-guest).

## Evidence and release checks

On December 21, 2026, three offline trials used Chrome Stable
159.0.8154.112 on Linux and the Pateat packer. Each trial signed a copy of
a regular WXT build with five content scripts. For the fixture, remove
the fixed manifest key, add `nativeMessaging` and set the version to
`0.1.0`. The verifier now refuses `nativeMessaging`, because the design
no longer uses it. The regular ZIP was 5,104,498 bytes. All three 5,134,473-byte
CRXs matched their pins and signatures, with a distinct ID and digest
each time. No keys or profiles remained after the trials.

The fixture exercises the packaging contract only. Before accepting
a release, check the actual managed build, its background entry point and
each script's match patterns, frames, timing and execution world. For
example, the aggregate checks cannot tell which script should run on
HTTPS and localhost for passkeys. Independently verify the build revision
and release provenance, then test installation and startup in Chrome.
