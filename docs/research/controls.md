# Controls for the browser experiments

These are historical observations from December 14–15, 2026. They explain
which comparisons the [original measurements](data/) support. All payloads
were synthetic. The guest tests used disposable Cloudflare Containers unless
a section names another environment. A blank cell means unobserved or
inapplicable. Times are in milliseconds. Trials with different settings
stay separate even when they used the same browser.

Run the [offline checks](fixtures/early-controls.mjs) with Node.js 26.15.1
from the repository root to recompute the paired results and compare the
controls using only the six CSV files below.

```sh
node --test docs/research/fixtures/early-controls.mjs
```

## Control surfaces and process lifetimes

On Windows with Chrome 158, Browser Use 1.0.12 could reuse an accessibility
tree element number in a later click through its internal helper. Its stock
MCP surface did not provide that helper. With WebMCP enabled experimentally,
a page tool returned 42 for 15 + 27. A file test matched SHA-256 for 32 MiB
of random bytes using an input selector, an absolute path visible to both
processes and a browser download directory. This was a shared-filesystem
test. It gives no measurement of client-to-server file transfer.

Two other controls explain why retaining an execution context and retaining
a browser need separate tests.

- On Windows with Python 3.13 and Harness 0.1.16, a second call to the same
  interpreter retained its process and variable. A second interpreter had a
  distinct process, variables and owner setting. A 13,000-character output
  was truncated. A 150 ms execution limit caused a timeout. The next call
  used a new process and lost the variable. This test used no browser daemon.
- In WSL x86-64 with Python 3.14.4, a 66-entry helper dictionary took 1,584
  bytes. A thousand shallow copies added about 1.51 MiB but shared function
  globals and owner state. Five helper processes used about 17 MiB of
  proportional set size each, taking 80–99 ms through import. Those figures
  exclude a running interpreter session's data and browser state.

### What the early browse harness exercised

The [transport comparison](runtime.md#transport-benchmark) used browse
0.4.0. Its MCP client and relay were modes of one executable. The relay
ran the outer script with QuickJS, using a fresh context per execution even
when it reused the thread and runtime. Explicit tab JSON state had a 1 MiB
limit. Ordinary local variables ended with the call. A default page
evaluation ran in a separate isolated world with DOM access. It received
the supplied arguments without inheriting the caller's variables or
extension permissions.

A source comparison with the December 13 development build also exercised
the later Rust interpreter's prelude. Both preludes ran under Node's V8 with
a simulated Rust host. Navigation, evaluation and role-based clicks used
ordinary tool calls. A locator count needed a separate query helper and a
URL read used a synchronous host operation. Forwarding just the public
tool list to an asynchronous host would miss these distinctions. Neither
prelude trial measured real browser latency.

Eight URL normalization cases per build ran in a simplified Rust harness.
Five mocked extension suites covering grouping, loading, status, notices
and pairing passed 97 tests on the release and 98 on the development
build. The tests included rejection of the browser's extension management
page. A syntactically valid web URL can still be a restricted debugger
target. Tab names, a shared relay's tab list and tab groups confer no
ownership.

In the guest, a non-loopback port request could reach a test server bound
to all interfaces. It could not reach a loopback-only listener on either
lite or standard-1. The private relay was also unreachable that way. An
unpacked store archive initially got a WebSocket 403. Matching the
extension identity to the release manifest and using the supported
one-time pairing flow succeeded. That test covered browse alone.

The CLI benchmark sent one newline-delimited call with protocol version
2026-07-28 and client metadata, then read its reply before closing the
pipe. At EOF that client waited at most two seconds for outstanding work.
Timings inside the Durable Object included process startup, I/O, JSON and
process exit when applicable. The [last nine rows](data/browse-timings.csv)
tested 65,537 bytes, 1 MiB and 8 MiB of comment padding once per method.
All nine succeeded. Even the largest case establishes only what crossed
this internal channel. It sets no public input limit.

## Which profile data the tests actually read

The [archive comparison](storage.md#comparing-archive-and-snapshot-costs)
used the same image throughout. The original root measured 601,527,421
bytes and took 11,137 ms to save. A common base without the user data
directory measured 600,090,993 bytes and took 10,807 ms, excluded from
the comparison. After clean close, only the profile was archived using
tar and zstd level 1. Restoring it into a fresh guest from the common base
created a new snapshot. Both profile sizes had the expected new parent.
The old root was deleted before the final reads.

There were three saves per storage format and size. The smaller case had
four reads per format and the larger case three. All 14 reads recovered
the persistent cookie, session cookie and local storage marker. No actual
account, changed OS key or cross-image restore was tested.

- In the [profile rows](data/profile-evidence.json), snapshot save included
  writing the pointer. Archive save included packing, streaming the bytes,
  completing the PUT and cleaning up the temporary file. Disk readiness was
  the first completed exec for a snapshot and included full extraction for
  an archive. A full cycle ran through browser shutdown. The
  [snapshot-only control](data/relay-snapshot-trials.json) timed the API
  after sync and excluded the pointer write.
- In the [larger trials](data/large-profile-trials.json), the small-file
  archive had three main reads. Other main archive reads and each save
  were single observations. The extra `altExec` and `altPull` reads used a
  separate Durable Object. The 211 MiB archive took 5,758 ms via stdin
  there. The two HTTP pulls took 5,091 and 5,215 ms including extraction.
  The 512 MiB pull took 16,392 ms. These elapsed times include work beyond
  object retrieval.
- Chrome checked markers and the count or size of the added files. The
  separate `checkall` runs read the whole tree sequentially before starting
  Chrome. For 6,450 files, first exec took 118 ms and the scan added 2,536
  ms. For 2 GiB those steps took 110 and 5,467 ms. A fast first exec can
  conceal deferred reads.
- In a different parent deletion control, the parent and child were
  476,300,143 and 426,913,752 bytes. Deleting the parent first returned
  409. After removing child then parent, both lookups returned 404. See
  the [longer chain test](storage.md#chain-test) for the branch layout.

## Interpreting network successes and failures

The [egress rows](data/controls/egress.csv) separate the guest's name lookup
from the [TCP DNS test](network.md#which-traffic-reached-the-handler).
They record one observation per tested family and destination form.
`address` reused an earlier resolution. `answered` describes the response,
without asserting a particular exit. The independent HTTP/3 client also
checked the protocol reported by its receiver.

- The tests used Debian trixie on standard-1. In `wildcard-off` the HTTP
  handlers were active with direct Internet disabled. The guest got a name
  lookup result even though the public resolver over TCP was unreachable.
  HTTP/3 and STUN timed out for both destination forms.
- The two `connect` cases in the CSV used clients that did **not** request
  the proxy. With direct Internet off, the lookup failed and the fixed
  address timed out. In a separate explicit CONNECT trial, each of the
  default network, an IPv4-routed virtual network and the dedicated tunnel
  reached the same test destination with valid TLS and HTTP 200, both with
  and without direct Internet. Six requests succeeded.
- In both `disconnected` cases the WARP client had registered and the network
  choice could be read back. Version 2026.9.3927.0 on Linux 6.18.66 had a
  TUN device but failed to apply packet filter rules. The connection command
  reported success while status remained disconnected. The successful
  probes used direct traffic.
- When registering overlapping handlers, the first match won. For each
  Internet setting, registering the wildcard first routed both names to it
  twice. Registering the specific handler first routed only its matching
  name there on both passes.

A separate propagation test used fresh calls to one hostname. The explicit
tunnel stayed on the same IPv4 exit. Before the change and on the next two
checks, the default HTTPS fetch still used a different IPv6 exit. On both
active checks, the implicit and explicit default networks matched the tunnel
for HTTPS fetch and plain HTTP over TCP. All four observations still matched
on each of the first three checks after removal. On the fourth, both default
bindings returned to the previous exit on both transports. The first tunnel
request during setup returned 404 and succeeded on retry before the change.
The sample gives no upper bound on propagation time.

### Where TLS failed

The [TLS controls](data/controls/tls.csv) separate client exit, target error,
upstream duration and overall Chrome invocation. The same target with an
untrusted test CA caused curl exit 60 and Chrome target error −202. Neither
request reached the Worker. Chrome's process exit was zero even on failure.
After trust was established, the Worker saw a successful upstream response.

An expired test certificate, an unexpected upstream EOF through a tunnel and
an unavailable IPv6 destination could all surface as 502. An HTTP response
alone cannot attribute the failure to interception. The two regular browser
controls, A and B, each returned page content twice. Forced QUIC produced
target error −356 in all three cases, including the direct baseline. Use the
independent HTTP/3 results for protocol comparisons. An unrelated connection
error elsewhere in the browser does not diagnose the target.

### Reconstructing the paired relay statistics

The [relay trials](data/controls/relay.csv) use the Node WebSocket API and
basic guests. Keep the two scheduling policies apart. The trials differed
in image, placement and time. The two routes in each pair used the same
guest, relay logic, authorization and destination. Both ran with Internet
enabled. The clock started at socket construction and excluded browser
startup and local CONNECT processing.

1. Group by policy, workload and batch. Within each batch use the pair and
   order columns to recover the alternating route order. Omit pair 1 from
   **both** routes in all four batches. That leaves 20 pairs per series.
2. For echo, read the cumulative opening, first ping, tenth ping and final
   1 MiB reply. Subtract opening from the tenth ping to time the ten trips.
   For each site workload, the middle columns instead mean TLS completion
   and the first 64-byte response. A fresh site TLS session carried both
   responses. Subtract the preceding milestone from completion to time the
   last 1 MiB in either test.
3. Compute each route's median and nearest-rank p95 separately. Subtract
   intercepted time from public time **within pairs** before counting wins
   or taking the median difference. On the Durable Object tunnel, public
   opening took longer in 18 of 20 pairs but public completion took longer
   in only 9. The median paired completion difference was −0.75 ms. See
   [the route medians](network.md#public-wss-versus-intercepted-ws).

The six unpaired `default_off` rows used Node 22 on Alpine with direct
Internet disabled. An instance assignment failure preceded the test. All
four echo trials finished. The site trial timed out once before a successful
3,441.1 ms run. Keep the failed row when assessing reliability.

## Mount visibility and recovery

The [mount rows](data/controls/mounts.csv) cover a Worker implementing an S3
subset against an R2 binding. First read and reread measured a separate
input. Close, rename and visibility are cumulative from opening an output.
Visibility required the final key to appear and the temporary key to
disappear. All 24 completed trials passed a subsequent SHA-256 check.

- The first 12 rows used three concurrent configurations on one standard-1
  guest. TigrisFS 1.2.6 used a one-second retry interval. rclone 1.76.1 used
  a one-second write-back. Filter to the first three trials per configuration
  to reproduce the [4 MiB comparison](files.md#4-mib-mount-test). Trial 4
  explicitly synced the file before close in **each** configuration.
- The loopback `silent` and `continue` controls varied the interim response.
  The body column times completion of the forwarder's body read. The 256 KiB
  controls omitted Expect. The first small silent attempt returned 500 and
  the table contains its successful repeat. The four `repeat-intercept` rows
  used the original route as a separate comparison.
- With a 503 injected on a 512 KiB PUT, close took 3 ms for zero write-back
  and 164 ms for one second. The former had no queued or active transfer
  and no validated bytes before shutdown. The latter showed one queued item
  and recovered. TigrisFS and its sync-on-close variant took 74 and 138 ms
  respectively and both recovered. The observation window was finite.
- In the independent file-backed JuiceFS 1.4.2 control, close took 40 ms
  and rename 41 ms from write start. With the SQLite metadata retained,
  remounting recovered the same bytes.

### Two earlier rclone checks

With one-second write-back, the first list showed only the 8-byte input
and 6-byte output. A 4 MiB output appeared later and matched its digest.
Non-root Chrome 159.0.8154.58 and browse 0.4.0 used a scoped mount for
file reads and writes, file input selection followed by a page read, a PNG
screenshot and a small Blob download through a temporary filename. PDF
generation stopped at the default Labs setting. Neither large concurrent
downloads nor attribution across tabs was tested here.

With four-second write-back on rclone 1.60.1-DEV, both direct Internet
settings produced matching 4 MiB objects. Immediately after close there
was one queued operation and no final object. With an injected PUT failure
there was still one queued item, two aggregate errors and zero errored files.
The failed object never appeared during observation. A queue endpoint
returned 404 on that build, though aggregate counters worked.

In a separate WSL exercise, a simulated 4 MiB rename triggered a directory
notification. Replacing the name **after** the observer opened the file left
the original digest readable from that handle. This does not cover a
replacement before open or establish a remote upload.

## Reading the HTTP response trials

The [HTTP table](data/controls/expect.csv) preserves three experiments from
December 15 JST. Each row records one HTTP/1.1 request. The trial number
restarts within a request group. Preserve row order and include the wait
limit and size when grouping. An interim response, when present, was 100.
The final status is separate. Empty digest cells belong to rejections before
the body was sent.

Raw sockets used Node 24.22.1. Timing started at the header write after TCP
or TLS connection. `body_ms` measures the first write and `final_ms` the
final status line. The cause distinguishes immediate writes, interim responses
and client timeout. Curl reported only overall elapsed time, converted from
seconds, and status order. Its blank intermediate timestamps are intentional.
The synthetic TLS fixture omitted certificate checks on its test host.

| Test | Scope | Reproduction notes |
| --- | --- | --- |
| `read` | 156 requests to a body-reading Worker | Fresh 4 MiB requests, direct Internet off. Each date and scheme had one immediate request, three 1.5 s waits, a 10 s wait and a header-only rejection. |
| `forward` | 52 requests to a separate origin Worker | Five bytes or 4 MiB, compatibility date 2026-12-13. Curl compared direct and intercepted traffic in the same deployed guest. Raw tests disabled direct Internet. |
| `probe` | 10 requests to the feature test receiver | Compatibility date 2026-12-07 with Node compatibility. Eight body digests matched and two controls returned 403. |

For the [matched comparison](expect-continue.md#a-handler-consuming-the-body),
use local Docker 29.10.2 with workerd 1.20261213.1 and deployed basic Containers
on Debian trixie. Select the four common compatibility dates, excluding the
extra December 15 deployment. Local 1.20261207.1 gave zero interim responses in
eight body-reading requests with Expect. Local 1.20261211.1 gave 24 in 24. The
latest local build and the deployed runtime differed even on identical
compatibility dates. Across the full `read` experiment, all 130 sends matched
and all 26 rejections returned 403 before sending.

All forwarding digests matched. Of the raw forwarding requests that used
Expect, 10 of 10 local requests got 100 and zero of 10 deployed requests
did. For curl, restrict the comparison to the three Expect trials per
scheme per route. Avoid combining curl durations with raw socket times.

The [feature vectors](data/controls/features.csv) follow the
[fixture names](fixtures/features.mjs). An exception cell records its class.
Exclude `moduleUndefined`, which was true everywhere. Each receiver row
represents four identical observations on that scheme. Both groups matched
the deployed Worker and Durable Object, while none of their six Expect
requests got an interim response. Similar API behavior cannot identify the
version of every forwarding component.
