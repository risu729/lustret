# When is a browser download complete?

A successful rename can leave an empty object under the final name. Require
evidence from the browser **and** the destination before handing a file to
another task. The following experiments tested different parts of this path.
They never constituted a single production download. Lustret used one of these
mounts until it changed to
[plain folders](lustret-files.md#the-files-in-the-guest).

## File lifecycle

For a reproducible trial, serve known random bytes from a local page. Capture
the browser's download identity, originating tab, completion or cancellation and
actual size. Monitor temporary and final names in a per-session directory.
Include two tabs saving the same suggested name. Reject ambiguous attribution. A
disappearing `.crdownload` alone cannot distinguish cancellation from
completion. Re-fetching the URL may change the result for POST, blob and
single-use downloads.

In the [browse discussion](https://github.com/anomalyco/browse/issues/506) and
[earlier PR](https://github.com/anomalyco/browse/pull/559), check the exact
build for download events, file access and whether completed files can be tied
to a tab. A download directory and a relay RPC for reading files cover different
steps.

A candidate handoff sequence is:

1. Reserve an opaque transfer ID and a unique object generation. Store the
   human-readable name separately. Only accept the designated task's files.
2. Finish the browser write. Sync the final file and inspect the error. Finish
   any outstanding multipart upload.
3. Independently check the final object version, expected size and, when
   required, bytes or digest. Tie verification to the observed version. A
   multipart ETag alone is insufficient.
4. Publish once both signals match the current generation. A delayed event for a
   placeholder or an older retry cannot replace it. Verify an intentional
   zero-byte file against its own expected size.
5. Issue a short-lived download link on demand. Keep transfer retention separate
   from link expiry. On shutdown, wait for confirmation or leave the transfer
   incomplete. On recovery reconcile outstanding generations before returning
   success.

For inputs, create the session before the upload. Pre-populate the directory or
invalidate metadata caches before opening an externally written key. A small
scoped staging area avoids exposing an entire archive. For a recurring
service-to-service path, authorize one already identified file rather than
accepting arbitrary source URLs.

## Mount options evaluated on 2026-12-14 and 15 JST

| Implementation | Trade-off for this workload |
| --- | --- |
| [rclone 1.76.1](https://rclone.org/commands/rclone_mount/) | VFS writes tolerate reopening through a local cache. A queue counter alone cannot confirm publication. |
| [TigrisFS 1.2.6](https://github.com/tigrisdata/tigrisfs) | Can stream parts while Chrome writes. Verify S3 compatibility, flush and copy behavior with the specific backend. |
| [s3fs 1.98](https://github.com/s3fs-fuse/s3fs-fuse) | Object copy and deletion can expose intermediate rename states. |
| [GeeseFS 0.43.9](https://github.com/yandex-cloud/geesefs) | Asynchronous memory writes make synchronization and rename tests important. |
| [Goofys 0.24.0](https://github.com/kahing/goofys) | Sequential writes and close semantics conflict with reopen and seek requirements. |
| [Mountpoint for S3 1.26.0](https://github.com/awslabs/mountpoint-s3) | Targets Amazon S3. General-purpose buckets lack the rename behavior this flow needs. |
| [JuiceFS 1.4.2](https://juicefs.com/docs/community/architecture/) | POSIX namespace via a metadata database. Consumers need that database or a separate export. |

In a local JuiceFS file-backend test a 4 MiB file survived rename and remount
with the SQLite database intact. The object was a chunk, not a file accessible
by its display name. Logical chunks of 64 MiB contain slices made of blocks,
normally up to 4 MiB. Replacing metadata can rename cheaply. Evaluate database
recovery, listing order and maintenance operations separately before choosing
this for shared storage. This trial measured no R2 performance.

## 4 MiB mount test

Real mounts on the same guest, three runs per configuration. A Worker translated
a subset of S3 calls to an R2 binding. Native S3 signing and multipart support
were outside the test. Directory and attribute TTLs were zero. A Python writer
closed a temporary file and renamed it. The observer waited for the final key
and disappearance of the temporary key, then compared the digest. Reads used a
separate input. Median milliseconds, write milestones cumulative from start.

| Mount | First read | Reread | Close | Rename | R2 confirmed |
| --- | ---: | ---: | ---: | ---: | ---: |
| rclone writes, 1 s write-back | 174 | 100 | 721 | 880 | 2337 |
| TigrisFS | 310 | 55 | 150 | 270 | 11258 |
| TigrisFS with fsync-on-close | 170 | 76 | 118 | 276 | 11163 |

Explicit fsync in two additional trials made close take 10,567 and 10,452 ms.
The [HTTP control](expect-continue.md) isolated a transport wait. With default
metadata caching each tested mount missed an externally added key in four of
four immediate opens. With a synthetic 503 on a 512 KiB PUT, zero write-back
could report both queue and transfers empty without confirmed storage. At one
second a pending item appeared and its bytes matched after recovery. Both
TigrisFS variants recovered in this small test.

## Chrome streaming test

WSL2, Google Chrome 159.0.8154.58 headless, new profiles, a local HTTP source
serving 32 MiB at 1 MiB per 110 ms, in-memory S3 subset supporting HTTP 100.
Parallel runs make ordering more useful than throughput.

| Mount | Byte matches | Observation |
| --- | ---: | --- |
| rclone off | 0/3 | Chrome reopened and sought in its temporary file without truncation. |
| rclone minimal or writes | 3/3 each | About 32 MiB in local cache. Body PUT after delivery ended. |
| TigrisFS 1.2.6, no disk cache, memory limit 96 | 3/3 | First 5 MiB part at 681–684 ms. Six parts before delivery ended at 3542–3545 ms. |
| TigrisFS, `part-sizes 8:10000` | 2/2 | First 8 MiB part at 918 and 921 ms. |

Final copy was observed 437/457/461 ms after the 32 MiB source ended. In one 160
MiB trial 19 of 20 parts started before delivery ended and final multipart
completion followed by 1.135 s. These include the browser, mount and relay. They
do not isolate rename latency.

## Follow-up on 2026-12-16 JST

- WSL,
  [patched TigrisFS](https://github.com/risu729/tigrisfs/commit/f4a9141dd6aa388bb442485937da3243a0d315e8),
  8 MiB parts, no browser, local mock S3. Thirteen of fourteen trials passed
  final-name fsync, independent HEAD/GET and SHA-256. The remaining trial
  intentionally rejected conditional copies. 32 and 128 MiB used CopyObject, 129
  and 160 MiB used UploadPartCopy and completion. One 160 MiB rename returned
  while HEAD still showed zero bytes.
- Rejecting the conditional copy left the old key, aborted multipart and caused
  fsync to report EIO even though rename succeeded. A 512 MiB threshold let the
  160 MiB case use a single copy on the mock. A 429 after the placeholder added
  about 2.84 seconds with retries. See
  [flush and release](https://github.com/tigrisdata/tigrisfs/blob/v1.2.7/core/goofys_fuse.go#L506-L570).
- Separate deployed Container → outbound handler → R2 binding test. A zero-byte
  placeholder and an individual successful part did not publish a transfer. A 64
  KiB PUT, a 64 KiB copy through binding get/put, and 5 MiB + 64 KiB multipart
  all passed independent HEAD and conditional GET with length, version and
  digest. Ready count was zero before a simulated guest completion and three
  afterwards, unchanged by duplicate and late events.
- Five queue events covered placeholder, final PUT, staging PUT, copy PUT and
  multipart completion. No version was supplied and there was no per-part
  notification. The harness held events for 3.6–8.2 seconds. That is not an R2
  delivery benchmark.

The proposed first browser implementation selected FUSE and TigrisFS for
overlap. The v1 design pins the sender-side patch until the upstream flag is
available in the selected build or the deployed intermediary passes the
interim-response control. A full native S3 copy path with real Chrome signals,
guest fsync and R2 remains to be tested. A local file followed by a single
immutable PUT is a useful control when local capacity permits it.

## Conditions to verify before handing a file to a client

In the tested version,
[FlushFile](https://github.com/tigrisdata/tigrisfs/blob/v1.2.7/core/goofys_fuse.go#L506-L570)
does no work. The close option acts at release. A
[tree sync](https://github.com/tigrisdata/tigrisfs/blob/v1.2.7/core/goofys.go#L1220-L1244)
does not propagate each file's error. Wait for the browser's final name,
fsync that file with error reporting enabled and check its committed object
independently. Require the correct task, transfer generation, final key,
size and object identity. Verify the whole digest where required. An
initial zero-byte object can be a placeholder or a real empty download.
A multipart ETag alone cannot settle the question.

Above the
[128 MiB threshold](https://github.com/tigrisdata/tigrisfs/blob/v1.2.7/core/cfg/flags.go#L302-L306),
a rename can use UploadPartCopy. The
[sender](https://github.com/tigrisdata/tigrisfs/blob/v1.2.7/core/backend_s3.go#L815-L825)
sets `x-amz-copy-source-if-match`. In December 2026, R2's
[S3 compatibility table](https://developers.cloudflare.com/r2/api/s3/api/#implemented-object-level-operations)
listed this header as unsupported for that operation. Whether the service
would ignore it or reject the copy was untested. Even HTTP 200 can carry
an XML error in a copy or multipart completion response. Check the body.
The patch for interim responses changes waiting behavior only.

Test 128 MiB, just over the boundary, 160 MiB, duplicate names, cancellation
and interrupted writes against the real storage path. Correlate guest
completion with the final PUT, copy or multipart completion. If a result
is ambiguous, withhold the file reference until reconciliation. Never
repeat a site submission to recover an uncertain download.
