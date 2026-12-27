# Delivering a browser and its extensions

These Linux amd64 experiments, recorded on December 21, 2026 JST, tested
individual inputs to the [managed browser design](lustret-pateat.md).
They used synthetic data and disposable browser profiles. None establishes
that the service can restore a live profile or safely start a managed login.

Run `node docs/research/fixtures/delivery-controls.mjs` from the project root
to [check the recorded observations](fixtures/delivery-controls.mjs).
The tables use 1 for true, 0 for false, blank for no observation and spaces
between event names. Times are milliseconds unless marked otherwise.

## Test inputs

| Input | Verification |
| --- | --- |
| [Chrome Stable](https://dl.google.com/linux/chrome/deb/) 159.0.8154.112-1 | Debian 13 amd64 package, 151,773,312 bytes. SHA-256 `41145cd1d7b45a1e6138cb5dd57af3ceadd500693c011638c9befc8be8cede84`. Verify InRelease with the [Google signing key](https://www.google.com/linuxrepositories/), then verify the index and package in that order. |
| [browse 0.5.1](https://github.com/anomalyco/browse/releases/tag/v0.5.1) | SHA-256 of `browse-extension-0.5.1.zip` is `49a592cd3c2c6131c332da08a496aa22f1eb4f50c978e0d29960d84f96560e42`. |
| [Native executable](https://registry.npmjs.org/@opencode/browse-linux-x64/0.5.1) | The CLI and relay are in the same package. Tarball integrity is `sha512-IcEFCEa+ujt5vMZgcf69wmmIFG2vGvpmb0Ea9Q7n5CxxvI7HRxOU709AeKPBkTxpE1kFe5gnKSwloWcMTk4avA==`. |

Use the tested versions for comparison. If a signed repository rolls past a
build, distinguish a fresh series from a replay. Do not substitute an
unverified binary. The [browser controls](browser-controls.md) include a
different Chrome for Testing version for the transport experiments.

## Guest image

The rollout plan separates the software inside an image from the code that
starts it. A pinned Debian 13 slim base, OS packages, Chrome including the
Debian revision, the matched browse release, TigrisFS and the guest programs
are image inputs. Track OS package upgrades independently of the base digest.
An update limited to the Worker or managed Pateat does not rebuild the image.
[A script](../../.github/scripts/kept-image.sh) does this since 2026-12-27.
Until then every release stored another image: 18 in the 15 hours before, of
which one had changed an input.

1. Build and test one Linux x64 image in GitHub Actions. The guest programs
   prepare and unmount task storage, start and check the relay, install verified
   files, supervise Chrome and close it cleanly over a private pipe. Keep
   exclusive leases and snapshot publication with the Durable Object. Use
   synthetic data in CI. Do not put Chrome layers or tarballs in public
   [artifacts](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/download-workflow-artifacts)
   or shared caches.
2. Publish the tested image from protected main only, using
   [Cloudflare's registry](https://developers.cloudflare.com/containers/guides/image-management/#push-images-with-ci).
   The proposed permissions are Workers Containers Write at account scope
   and an editor scoped to the existing Worker for deployment. The latter
   cannot restrict the former to one image. In cf 1.2.0, the
   [temporary Docker credential](https://developers.cloudflare.com/api/containers/registries/credentials/methods/generate/)
   covers push and pull for 15 minutes. Keep it in disposable configuration.
   The parent token has its own lifetime. These are requirements to review
   before deployment. The experiments used no registry credentials.
3. For
   [Durable Object scheduling](https://developers.cloudflare.com/containers/guides/image-management/#use-images-with-the-durable_object-scheduling-policy),
   a built-in image needs no custom upload. The custom guest requires a
   Cloudflare registry reference. A public GHCR reference cannot be passed
   directly. Pin the registry manifest digest in `images.browser.reference`. A
   local Docker ID identifies a different object.
4. Start with the selected image handle or restore a compatible
   [snapshot](https://developers.cloudflare.com/containers/guides/snapshots/).
   Running guests keep their versions. Even a small OS update can change the
   digest and invalidate snapshot compatibility. Start a new generation of
   the same named profile and follow the ordinary sign-in policy. Protect
   versions used by active or recoverable guests when retiring old images.
   Keep the previous verified set after failure, subject to revocation.

## Installing and replacing extensions

The [isolated harness](fixtures/delivery/) uses non-root headless Stable,
local files and an isolated network namespace. The Chrome profile and key
material are disposable. The following experiments address different risks.

- **Pairing.** Package the real extension with a different key in each of
  three builds. Remove the key before installation, set
  `OPENCODE_BROWSER_STORE_ID` to the derived ID and pair with the real relay.
  [All three builds](data/delivery/pairing.csv) connected using protocol 3
  and the matching origin and version. All three reconnected after both
  processes restarted without another pairing. Trial numbers replace the
  three distinct synthetic identities.
- **Replacing an ID.** Install synthetic 1.0.0, write extension and website
  markers, close Chrome cleanly and copy the profile. In
  [three repetitions per condition](data/delivery/rotation.csv), updating
  with the same key kept the extension marker. A new key installed 2.0.0
  without the old marker. Removing the old external installation record
  made the old extension page unavailable. Keeping both records left both
  extensions accessible. The site's persistent cookie and local storage
  survived all nine cases. This does not rule out old startup code running
  before observation.
- **Native Messaging.** Install two synthetic extensions A and B together.
  List only A in the system host's allowed origins, then only B before the
  next launch of the same profile. With distinct keys in three pairs,
  [six allowed calls and six denials](data/delivery/host.csv) matched the
  expected origin. This tested host selection only. The owner later decided
  [not to use Native Messaging](lustret-pateat.md#startup-and-subsequent-reads).
- **Same-key updates.** A historical comparison used a copied profile and the
  same key with and without an update listener. On the first launch, the passive
  arm saw the new version in 0/5 trials in about five seconds. Calling
  `runtime.reload()` on `onUpdateAvailable` yielded 5/5. Both arms reached 5/5
  after a clean restart. An [independent repeat](data/delivery/upgrade.csv)
  reproduced the counts. Reload medians were 652 and 665 ms. The old version
  could run first. A preliminary asynchronous observation timed out during
  replacement. The recorded trials instead polled state written by the
  extension. Managed Pateat changes keys between releases and cannot rely on the
  same-key result.

## Update discovery

[Renovate 45.44.5 fixtures](fixtures/renovate/) used Node 26.15.1, the
[3.26.1 preset](https://github.com/risu729/renovate-config/tree/d515f1d8ffa2bd54167814902dac9542cb1be28b)
and local responses. They tested discovery and replacement with synthetic
assets, without opening a PR or activating an update. On 2026-12-23 the
attachment trial gave the same results with preset 3.26.2 and the rule for
`managed/pateat.lock` from the
[repository configuration](../../.github/renovate.json).

| Control | Observation |
| --- | --- |
| Chrome stable Debian feed | The regex manager and deb datasource selected 159.0.8154.112-1 from 159.0.8154.58-1. Major and Debian revision ordering worked. Feed signature verification was a separate check. |
| ZIP and managed CRX with checksums | Patch, minor and major updates selected the CRX digest. Missing or renamed CRX gave no matching digest. |
| Bytes changed after checksum generation | The proposed digest no longer matched the fetched bytes. Reject the update. |
| Current digest could not be matched | A new tag retained the old digest. Reject the update even when the diff looks valid. |
| Neither release had checksums | Content-based replacement worked with the fixture. The release contract still requires checksums. |
| Scope of the release-age exception | For release attachments the one-day wait changed to zero only for the selected dependency, manager and file. A matching major update was eligible for PR automerge. The Debian experiment had its own Chrome rule with zero delay. |

## Getting the managed CRX to the guest

The initial design verifies a release during CI and serves the pinned asset
through the private path described under
[automatic delivery](lustret-pateat.md#automatic-delivery-without-a-cross-repository-writer).
The per-file limit was 25 MiB. Check the actual managed size before rollout.
Reuse an intact file after local verification. For a new or changed version,
asset acquisition can overlap independent startup work. Streaming limits
buffering. It cannot by itself guarantee lower latency.

A [comparison download](data/delivery/release.csv) used the public
[Starship v1.28.1](https://github.com/starship/starship/releases/tag/v1.28.1)
Windows ARM64 ZIP, close to a 4.87 MiB ordinary Pateat sample. Seven anonymous
curl GETs through the test host's proxy each followed one redirect and
received 5,021,447 bytes. Verify SHA-256
`8036aa2d863278520252406757e55966e870b3ee5daf5bfd4b521c78b7d280d1`
on each response in memory. Do not unpack or execute it. Run the
[optional download probe](fixtures/delivery/github_release.py) with Python 3
and curl 8.4 or later to repeat the seven requests. It limits redirects to
HTTPS and reports timings without saving response bodies or redirect URLs.

Median redirect,
time to first byte, remaining body and total were 136.26, 283.13, 155.06
and 452.59 ms. The total ranged from 285.88 to 628.85 ms. First byte
includes the redirect. Medians need not add up.

The [larger R2 restore](data/large-profile-trials.json) took 5.758 s over
stdin and 5.091 or 5.215 s over HTTP interception. This included first exec
and unpacking roughly 211 MiB into 6,450 files. The workload and source
differ. Measure the asset binding, guest placement, cold path, local
verification and Chrome activation before comparing startup times.

### Local asset and cancellation checks

On 2026-12-21 UTC we ran the [transfer](../../runtime/managed-package.mjs)
on Linux with Node 26.15.1, Miniflare 5.20261216.0 and two versions of
workerd. Serve a synthetic binary at `/pateat-managed.crx` through an
`ASSETS` binding with the Worker first. Reject direct requests there.
Use a test guest with a writable stream that checks every chunk, counts
closes and reports a chosen exit status. Compare the digest independently.

| workerd | Compatibility date | Bytes | Writes | Result |
| --- | --- | ---: | ---: | --- |
| 1.20261216.1 | 2026-12-15 | 1,048,793 | 257 | Exact, one EOF |
| 1.20261217.1 | 2026-12-17 | 1,048,793 | 257 | Exact, one EOF |
| 1.20261217.1 | 2026-12-17 | 26,214,400 | 6,400 | Exact, one EOF |

Both dates worked without additional flags. Responses omitted
`Content-Length` and `Content-Encoding`. A local hit skipped the binding.
A missing asset returned 404 and never started installation. Short and
long bodies, a rejected write and a failed guest all blocked startup.
All 15 direct requests returned 404. There were no external requests.
This used a real local binding and a simulated exec channel. It does
not measure a production upload limit, guest transfer speed or placement.

The initial [Node test](../../runtime/managed-package.test.mjs) for
lease loss during the final write exposed a race. After cancellation,
resolving the write could still close stdin normally. The sender now
checks for cancellation before each write and immediately before close.
Interrupting either the first or last write in workerd produced no normal
EOF and released the locks. A guest might already have received bytes
or even completed an install when authorization ends. Discard it.

The [asset fixture](fixtures/assets/README.md) repeats these checks with
the [guest launcher](../../runtime/guest.mjs). It also verifies both
argument lists, the requested identities, pipe options and signal,
and simulated failures before the installer starts. The two local
runtimes produced 41 observations in total, including refusals for
status 2 and 127. The fixture runs no Linux guest commands.

### Chrome and the two installation directories

On 2026-12-21 UTC we used the pinned Chrome Stable on Linux with a
disposable profile, fresh keys and three synthetic MV3 extensions. Keep
A in `/opt/google/chrome/extensions`. Put B1 in
`/usr/share/google-chrome/extensions`, restart, replace B1 with B2,
restart and then remove B2. Each of two independent runs returned
A and B1 twice, A and B2 twice, then A alone. All ten launches closed
cleanly. We verified the expected worker markers, IDs and versions in
18 replies. The other 12 probes returned no valid reply, even when the
old file remained on disk. A missing reply after startup cannot rule out
earlier execution of withdrawn code.

Repeat with the
[guest installer](https://github.com/risu729/lustret/blob/b0a8506daa887613bc61ed8bcd8c4b9f41e995c2/guest/supervisor/cmd/pateat/main.go)
compiled offline with Go 1.27.5. Generate the two managed CRXs with different
signing keys and compare each worker's reply with its ID, version and a fresh
challenge. The first probe budget of seven seconds from launch missed A under
load even though both install events arrived. Wait for both events before
beginning active probes. The first event wait reached 11.99 seconds in the final
run. These timings are specific to a contended, single-CPU fixture.

All five launches then closed cleanly. Initial install, replacement and
a simulated approved rollback returned 3, 0 and 0 for check, install
and recheck. Two unchanged restarts needed only the first check, which
returned 0. A stayed in place. B1 answered on launches one, two and five.
B2 answered on three and four. The installer refused a collision with A,
truncation, changed bytes, trailing data, an extra temporary hard link
and a missing package. No refused case launched Chrome.

The test mapped one unprivileged host user into separate user namespaces.
The installer ran as 10002 and Chrome as 10001 with read-only mounts for
the managed files. Both had zero effective capabilities and
`NoNewPrivs=1`. Verify the real container separately. These synthetic
extensions held no grants and had no access to a vault.

The [installer fixture](fixtures/managed/README.md) repeated the five
launches and six refusals through the actual `role pateat` executable.
Both roles had matching real, effective, saved and filesystem IDs,
no supplementary groups, five zero capability masks and
`NoNewPrivs=1`. The nested namespaces supplied those restrictions.
The trial did not exercise the image's `setpriv` transition, run
`role supervisor` or prove ownership separation in a single Container.

## Catalog cost

At the
[Recludat test revision](https://github.com/risu729/recludat/tree/c5b36b50f0472010c6855ef7e9ccb4902323f38d)
with
[the matching Pateat reference](https://github.com/risu729/pateat/tree/c1097523dc5d04b36970f1e31b221ae510659972),
the Linux host had four CPUs and Node 26.15.1. Each new process cloned a
synthetic URI and TOTP fixture into 1,024 records with distinct IDs and built a
reference with the ordinary client. Six pairs alternated which approach ran
first. Time `openVerified`, ID checks, field evidence generation and JSON
serialization on identical inputs. Reopening 64 records at a time rechecked the
entire encrypted input on each of 16 calls. The single-open arm used the
existing enrollment path.

The [timing control](fixtures/catalog/) uses fresh Node processes.
The [six pairs](data/delivery/catalog.csv) each produced the same 680,961
bytes as the reference. Median times were 2,268 ms for the paged arm and
394.5 ms for one open. Order 1 means paged first. Late runs shared CPU
with other tests. This excludes provider sync, revocation checks, transport,
consumer validation, matching, secret release, Chrome and hosted memory limits.
The 27 existing managed, pagination and protocol tests were separate
regression checks. Do not extrapolate to the maximum supported size.

A second control paired
[the packaged producer](https://github.com/risu729/recludat/commit/ad63dadc78c5cee1edb498b18343c758aca9d0e6)
with
[the consumer trial](https://github.com/risu729/pateat/commit/64ac6cedd5b17695b622d22c6f721b131ceefc71).
It used matching locally built distribution files including both WASM outputs.
The ordinary `siteAccount` path asked for managed usernames with identical
synthetic values, excluding non-matches by the Never URI mode. The page
substitute could not choose. Count requests after preparing the candidates,
excluding setup.

The [seven cases](data/delivery/choices.csv) cover the 64-item page boundary.
With 129 items and 32 candidates, two full scans per candidate gave 192 page
requests and 32 field requests. The 33-candidate control issued none. The
message and distinct counts describe the comparison input. Clearing the array
means its entries were overwritten, with no guarantee of memory erasure. When
the second lookup encountered revocation, a changed snapshot, navigation or
quarantine, the [four interruption controls](data/delivery/interruptions.csv)
read one username each and sent no partial comparison. Neither series counts
provider syncs. Keep these historical references separate from the
[current selection contract](lustret-pateat.md#how-much-data-does-selection-need).

The subsequent
[Recludat comparison](https://github.com/risu729/recludat/blob/e8171c4865b7e1372151c3fe5710f8cb968bfed5/docs/research/managed-comparison.md)
counted syncs separately. After the first search of 129 synthetic items,
comparing 32 login names with catalog reuse cut additional metadata pages from
192 to zero and SDK snapshot opens from 96 to 32. Both paths still made 96 mock
provider syncs. Only the experimental batch reduced that count to two. These
counts describe one connection and do not measure browser latency.

## TigrisFS update

For the later [HTTP control](expect-continue.md), the
[Go test](fixtures/tigrisfs/lustret_test.go) exercises the actual S3 client
configuration on Linux amd64, Go 1.27.5. Apply
[the change](https://github.com/tigrisdata/tigrisfs/pull/80) at
[f4a9141](https://github.com/tigrisdata/tigrisfs/commit/f4a9141dd6aa388bb442485937da3243a0d315e8)
to
[v1.2.8](https://github.com/tigrisdata/tigrisfs/tree/e1104591057ed62e449963a6df55b02a2bf8d384).
Check default, enabled and explicit false. Measure the time from reading the
headers to the first body byte on a loopback HTTP/1.1 receiver that sends no
interim status.

| Single trial | Expect | Delay in ms |
| --- | --- | ---: |
| 256 KiB PUT | absent | 0.003 |
| 4 MiB PUT, default | 100-continue | 10,001.384 |
| 4 MiB PUT, flag | absent | 0.007 |
| 8 MiB UploadPart, flag | absent | 0.462 |

All payload sizes and digests matched. The flag permits sending a body
even if the server will reject the headers. This control excludes FUSE
and Cloudflare. Keep the [earlier version](fixtures/) separate. Recheck
whether the patch is needed when the upstream client or HTTP path changes.

[Browser research](./)
