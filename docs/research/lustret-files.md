# Browser file transfer and egress

December 21, 2026 JST. [Lustret](lustret.md) needs files to cross two
boundaries. MCP clients transfer data to and from a task. Chrome attaches
or saves a file inside the guest. Success on one side proves little about
the other. The following checks use synthetic data.

## Upstream status

| Boundary | Evidence | Consequence |
| --- | --- | --- |
| Client ↔ tool | The [experimental MCP Files draft](https://github.com/modelcontextprotocol/experimental-ext-file-uploads/blob/de5d3fb0e82cbc6ed3c5f2644704f6d81897106b/specification/draft/file-uploads.md) covers both directions. An [earlier trial](https://github.com/risu729/handbook/blob/main/research/mcp/files.md) passed directly but lost both capabilities through a Portal. | Retest the pinned revision and actual clients. Do not require that every client supports this draft. |
| Guest → page | Browse merged [inline base64 uploads](https://github.com/anomalyco/browse/pull/372) and [chooser-trigger support](https://github.com/anomalyco/browse/pull/392). Check the [pinned release](https://github.com/anomalyco/browse/tree/v0.5.2). | Exercise `setInputFiles` on a file input and a button that triggers a chooser. Check the actual uploaded digest. The path-copy and inline limits are separate. |
| Page → guest | [Issue 506](https://github.com/anomalyco/browse/issues/506) was open. [PR 559](https://github.com/anomalyco/browse/pull/559) closed without merging. The [event API](https://github.com/anomalyco/browse/blob/v0.5.1/rust/crates/browse-script/src/prelude.js#L631-L634) lacks a download wait. | Check newer releases first. A private control pipe coexisted with browse 0.5.1 on Stable for [27/27 local downloads](browser-controls.md). Test concurrent actions in the same frame, a real mount and object publication. |
| Guest → object store | [FUSE and object tests](files.md) and the [HTTP investigation](expect-continue.md) covered parts of this chain separately. [TigrisFS PR 80](https://github.com/tigrisdata/tigrisfs/pull/80) and [workerd issue 7842](https://github.com/cloudflare/workerd/issues/7842) were open. | The [v1.2.8 flags](https://github.com/tigrisdata/tigrisfs/blob/v1.2.8/core/cfg/flags.go) lack the proposed switch. The [v1.2.8 control](delivery-controls.md#tigrisfs-update) verified patch application and a local receiver. Retest the deployed intermediary and keep the [earlier patch](fixtures/tigrisfs/) separate. |

The draft's multi-step interaction can resume the same arguments with
`requestState`. Check the status of
[download targets for tasks](https://github.com/modelcontextprotocol/experimental-ext-file-uploads/pull/25)
and
[server-to-server input](https://github.com/modelcontextprotocol/experimental-ext-file-uploads/pull/11)
before depending on either. Both were open at review time. The older Portal test
returned `-32021` before either file transfer began.

For browser input,
[the pinned CLI](https://github.com/anomalyco/browse/blob/03878e2156992152473bb5ad8886de7d7aabb35c/README.md#L277-L282)
documents a 50 MB aggregate path-copy limit and about 10 MB inline. Test a 32
MiB input using a task path. The
[event API](https://github.com/anomalyco/browse/blob/03878e2156992152473bb5ad8886de7d7aabb35c/rust/crates/browse-script/src/prelude.js#L631-L634)
also lacks a file chooser wait.

See [the later isolated browser controls](browser-controls.md) for the tested
upload modes, ordinary downloads, Blob URLs and the ten-second wait on some
click paths. The [earlier PDF control](controls.md#two-earlier-rclone-checks)
used browse 0.4.0 with Labs off by default. Browser completion still needs a
separate object commit and client delivery check.

## Proposed transfer contract

1. Reserve an input with filename, type, size and expected SHA-256.
   The reservation can open a task without starting Chrome. Put exactly
   that object, verify the bytes, then expose the input. Give a client
   without native file support an explicit supported transfer method or
   report that it cannot complete the operation.
2. For output, keep the action, transfer status and download authorization
   separate. Reserve a GET only for a committed task file. Bind credentials
   to the owner, task, method, object, size, direction and deadline.
   A short-lived transfer reference must not carry a Portal or MCP credential.
   Reject other destinations, redirects, arbitrary URL fetches and replay.
3. One candidate is a dedicated transfer origin with a required temporary
   header. Test whether each client can actually send it. Keep it separate
   from login and management origins. Apply no-store, attachment disposition,
   binary content type, nosniff and a restrictive sandbox. Do not issue
   ambient cookies or grant broad CORS access. Sanitize display names.
   Approve any routing exception independently.
4. Keep committed inputs read-only and outputs per run. Reconcile metadata
   caches before using a newly supplied file. Isolate temporary paths.
   [Additional file roots](https://github.com/anomalyco/browse/blob/v0.5.1/rust/crates/browse-relay/src/relay.rs#L1423-L1436)
   can leave default temporary roots accessible. Check paths after
   normalization, symlinks, copies and access across tasks. Expose neither
   the user's archive nor the browser profile.
5. Evaluate a private S3-compatible adapter using a scoped intercept and an R2
   binding. Allow only necessary operations and prefixes. Bind a copy's source,
   version and destination and every multipart ID to one run. Keep storage
   credentials out of the guest. Start tests with 8 MiB parts and a 512 MiB
   multipart-copy threshold. A conditional streaming copy still needs
   source-version and size checks. Apply
   [R2 limits](https://developers.cloudflare.com/r2/platform/limits/) and
   enforce per-task byte budgets independently of headers.

## When a download becomes usable

- Observe [browser download events](local-controls.md) over a private control
  pipe. Try `allowAndName`, join the initiating frame and document to the
  current tab and operation, and use the GUID as the file identity. Reject
  ambiguous attribution. The suggested name is display metadata.
- Match completion, received bytes and the final file. The protocol can omit
  the path. Open only the expected file in the restricted directory and check
  its own `fsync`. Rename, close, directory sync, disappearance of an
  intermediate name or a zero-byte placeholder each leave uncertainty.
- Record the actual object commit, including key, size, version and ETag. Verify
  independently by
  [HEAD and conditional GET](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/).
  Compare the final content digest. A multipart ETag does not establish file
  integrity. A successful part is insufficient.
- Publish an immutable file handle exactly once after these checks agree on
  the task, run, generation, operation, GUID and object version. A real empty
  file goes through the same checks. For explicit writes, screenshots or PDF
  export, replace the browser download signal with that producer's completion.
- Use completion events in the normal case. Reconcile missed or duplicated
  events before releasing a task. Reject late completion after cancellation
  or generation changes. Abort unfinished uploads and expire leftovers.
  Keep completed-file retention separate from URL lifetime and profile lifetime.

Test 0 bytes, 4, 32, 128, 129, 160 and 256 MiB and the first over-limit
request. Include POST responses, Blob URLs, redirects, parallel same-name
saves, equal lengths with different bytes, an input added after mount,
a canceled transfer, 429/503 responses, a lost commit reply and a restart
between completion and publication. Check actual Chrome → FUSE → private
adapter → R2 explicitly. The component trials do not establish this path.

### The file mount

The owner chose FUSE with TigrisFS on 2026-12-16. `/files/in` and `/files/out`
in the guest are [TigrisFS mounts](../../runtime/guest.mjs). Their S3 calls go
to a name that only the Container's HTTP intercept knows. The
[private Worker](../../runtime/storage.mjs) answers them from an R2 binding and
puts the prefix of the task before every key. The intercept fixes the task, and
the guest holds no storage key.

- `in/` is for uploads. The mount forgets what it knows after a second, so a new
  file shows up soon. The Worker refuses every change there. The mount keeps
  showing such a change until it ends, but it never reaches the bucket. It keeps
  every refused change in memory. After 256 MB of them another one hangs
  until the browser stops. `out/` has its own program and goes on.
- `out/` is Chrome's download folder. Scripts can also save there and attach
  files from both. Nothing else writes there, so this mount remembers what it
  knows for a day. On 2026-12-25 UTC a screenshot into `out/` took about 8.5
  seconds in the deployed Container, when one mount with one second served both.
  Around every write browse looks for the new name about ten times. Each look
  asked the storage twice in a row. The same steps with 0.4 seconds per call
  took 10.5 seconds locally with one mount, and less than 0.1 seconds with two.
- Chrome renames a download once it is complete. The guest's
  [report](../../guest/supervisor/src/bin/files.rs) therefore skips the
  temporary names, calls `fsync` on every other file and names those that
  succeeded with their size. The task [records](../../runtime/files.mjs) a file
  only if the bucket has it in the same size, together with its ETag. A file
  that changes later gets a new ID. No download events are needed for this, so
  the task does not know which tab started a download.
- The report runs after each script, on `status` and before a save. After a
  script the reply waits up to 20 seconds for it. A larger file appears in a
  later `status`. If a report is still running then, `status` does not wait for
  it. A file that the storage refused stays unlisted and the agent gets no
  reason.
- A download does not keep the browser open. A long one needs `keepOpenMinutes`.
- Before Chrome closes for a save, the runtime unmounts both. The saved copy
  of the disk must not contain them. A process that waits for a mount without an
  answer cannot even be killed, and Chrome would then not close. If the last
  report or an unmount fails, the runtime kills TigrisFS and detaches what
  is left. The last files are then lost, but the profile is saved.
- While a script runs, the runtime looks for a missing name in both every 20
  seconds. Without an answer within 70 seconds it kills TigrisFS, detaches both
  mounts and mounts again. Calls that waited fail at once, and the script can go
  on. What was not stored yet is lost. A script that has to stop waits only 10
  seconds, because the browser is given up after 30. The mount for `in/` asks
  the storage for every look. The one for `out/` mostly answers from what it
  knows, so a storage that is silent for it alone is not noticed.
- This is for a failure on 2026-12-25 UTC, in the first of five Containers after
  a release. Every save hung for minutes, and browse with it. The cause is not
  known. Locally a save also hung for as long as the storage did not answer. A
  kill ended it within 0.01 seconds, and a new mount worked. Uploads of up to 12
  seconds per part, 300 small files and refused writes held up no look for
  longer than 0.07 seconds.
- If a mount does not start, Chrome does not start either and the task ends. A
  named profile keeps its earlier copy.
- A task may write 20 GiB in total. A rename counts again, because the storage
  copies the file. A single copy ends at 5 GB. One task lists 100 files. Names
  with control characters are refused, because one of them would break the list.
- The files and all records of a task are deleted a day after it ends. A task
  that nobody ends could go on for a day, so there it takes two days from the
  last save.

TigrisFS runs as a user of its own, so that a script cannot stop it. The
[local run](lustret.md#building-the-workers) uses real Chrome, FUSE and TigrisFS
against the local R2 of the Workers runtime. It downloads 10 MB in two parts,
saves a screenshot, attaches it to a page and compares the bytes after the task
has ended. In a separate local trial on 2026-12-23 the storage never answered a
download of 1 kB and one of 300 MB. Both times the script's outcome arrived, the
profile was saved and the next task started from it. The checks do not cover
completed files above 10 MB or a real Cloudflare Container.

### Links for the client

`create_upload` and `create_download` return a link with 256 random bits from
[`transfers.mjs`](../../runtime/transfers.mjs). The bytes never pass through the
model or the MCP reply. An agent sends or fetches them with any HTTP client, for
example `curl`. Such a client has no login, so whoever has the link can use it.
These choices are open to change:

- The links use a public host of their own without an Access application. The
  host serves nothing else, and the public Worker passes its requests to the
  private one. **The owner must approve this host before it exists.**
- One object finds and issues every link, so a flood of guesses could block both
  tools. The public Worker answers 404 to a request without the form of a link.
  It counts the others with a
  [rate limit binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)
  and answers 429 after 60 in a minute. It counts each client's address (each
  `/64` with IPv6) in each Cloudflare location. The limit is approximate and
  does not stop a flood from many addresses. Someone who shares the client's
  address and location could use up its 60.
- A link works for ten minutes. It names one version of one file. A download can
  be repeated within that time. An upload cannot replace a complete one.
- An upload must have exactly the announced size, up to 100 MB. That is
  Cloudflare's
  [limit for a request](https://developers.cloudflare.com/workers/platform/limits/#request-and-response-limits)
  on the Free and Pro plans. The proposed SHA-256 and type are not implemented.
- Each upload gets a folder of its own below `/files/in`, so equal names do not
  collide. A script may see a new file about a second late, because TigrisFS
  remembers a folder that it has just listed.
- One object keeps the SHA-256 of every valid link. An unknown link therefore
  creates no object. The records are deleted when the last link has expired.
- [Workers Logs](../logs.md) record each request for a link. Cloudflare hides
  the part of the address that opens the file.
- The announced size counts against the task's 20 GiB, even if the link is never
  used.
- A task keeps its files for at least an hour after `create_upload`, so that a
  late upload is deleted with the others. The bucket should also delete old
  files by itself, because an upload that takes longer would stay.
- A download needs the task's ID and works until the files are deleted. The
  answer is an attachment without the file's name or type.

## Which traffic can use which route?

An [earlier test](network.md) found that HTTP and HTTPS interception with
Internet access enabled still allowed direct TCP, UDP and HTTP/3. An
IPv4 default route also left an IPv6-only destination using the platform's
normal exit. Selecting a virtual network does not guarantee a public source
address. Hostname routes can take precedence. The
[local trials](browser-controls.md) also found that Chrome could keep using
a backup proxy for other destinations after the primary recovered.

With no explicit selection, use the default virtual network. Preserve the
hostname for forwarded traffic to Workers VPC so existing per-host routes
apply. Do not copy those rules into Lustret. If a caller selects one of the
configured network names, prefer that network for relayed web traffic.
Resolve names to configured bindings internally. Do not offer an exclusive
exit mode. A page, API and CDN can use different routes. Direct traffic
does not inherit the network selection. The owner accepted this limitation
on 2026-12-23. An
[option that turns off traffic Lustret cannot relay](https://github.com/risu729/lustret/issues/23)
waits for a real use case. A
[local trial](network.md#what-chrome-sends-around-its-proxy) found that of the
transports tested only WebRTC's UDP goes around the proxy, and that one managed
policy stops it. DNS queries for TURN servers still leave.

| Flow | Initial behavior | Failure boundary |
| --- | --- | --- |
| Forwardable HTTP, HTTPS and WebSocket connections | Prefer the configured path, keep end-to-end TLS and recheck the destination at the exit. Include frames and background requests. | Only try an allowed alternate route for a public destination after confirming a routing failure before the operation was sent. Never retry a denial, certificate error, site error or uncertain submission that way. |
| Other public traffic | Allow direct public connectivity with standard Chrome QUIC, WebRTC and WebTransport settings. Browser QUIC and a tunnel's QUIC are independent. | Test IPv6, UDP, DNS, aliases, proxy exclusions, connection reuse and policy at connection time. Revisit individual transports if measurements show harm. |
| Control, enrollment, Portal, file channels and internal destinations | Keep these unreachable from website traffic, including direct connections. Use dedicated authenticated internal operations. | Fail closed across all transports. Test redirects, subframes, background execution, debugger targets and unrelated processes. |
| Proxy or tunnel infrastructure | Keep its required network connections separate from caller-controlled operations. | Check tunnel health and destination-visible routing independently. |
| Image and extension acquisition | Verify immutable inputs outside browsing. | Retain a compatible release above revocation floors or refuse startup. |

Blocking direct Internet access and disabling Chrome QUIC are useful isolation
controls for comparison. A browser flag cannot block other processes. The
initial behavior still requires demonstrable destination protection before
deployment.

### The site relay

Chrome uses an HTTP proxy inside its guest for every site. For each connection
the [proxy](../../guest/supervisor/src/network.rs) opens a WebSocket to a name
that only the Container's
[HTTP intercept](https://developers.cloudflare.com/containers/configuration/outbound-traffic/)
knows. The [private Worker](../../runtime/network.mjs) checks the destination
and connects to one of the site's addresses through the
[`cf1:network` binding](https://developers.cloudflare.com/workers-vpc/configuration/vpc-networks/).
TLS stays between Chrome and the site. For plain HTTP the proxy adds no header.

- Only ports 80 and 443 of a name on the
  [public suffix list](https://publicsuffix.org/) are allowed. The Worker
  refuses IP addresses, endings such as `.local` and `.internal` and the owner's
  own hosts. Those come from the secret `BLOCKED_HOSTS`, lowercase names
  separated by spaces. Each entry covers the names below it. If the secret is
  missing or malformed, no site opens.
- The Worker checks the name that the guest asks for. It does not read TLS. A
  script in the guest could ask for another site on the same CDN and then name
  the owner's host inside TLS. A page cannot. The owner's hosts must therefore
  keep their own login.
- A public name can point to a private address, and `cf1:network` also reaches
  the account's private networks. The Worker therefore
  [checks the address itself](#refusing-private-destinations) and connects to
  that address, not to the name.
- Chrome learns that a tunnel is open only after the binding reports the
  connection as opened. Whether that means that the site accepted it needs the
  trial on Cloudflare. The Worker waits 15 seconds. After a refusal or a failure
  Chrome tries no other route.
- Each side sends at most 256 KiB that the other has not passed on yet.
  Otherwise a large upload to a slow site would fill the memory of the Worker. A
  guest that ignores this loses the connection. One Worker isolate accepts 200
  connections.
- Chrome gets a site's last answer even if it is still sending. A broken
  connection stays broken and does not look like a complete answer.
- Chrome's own loopback exception stays, because the browse extension talks to
  its relay there.
- Direct Internet access stays off for now, so QUIC and WebRTC do not work. The
  accepted direct route for them in the table above needs the trial on
  Cloudflare first.
- Chrome 159 asks before it opens a public site over plain HTTP. A script cannot
  answer and got `ERR_BLOCKED_BY_CLIENT`. The policy `HttpsOnlyMode` turns that
  off. Chrome still tries HTTPS first and marks the page as not secure.

The [local run](lustret.md#building-the-workers) sends an HTTP request, a 3 MB
upload and its echo and one WebSocket from Chrome through this path to a
stand-in for the virtual network. It covers neither HTTPS nor a real network.
The [proxy's tests](../../guest/supervisor/src/network/tests.rs) cover the
tunnels of HTTPS, without TLS and Chrome.

#### Refusing private destinations

The Worker asks Cloudflare's public DNS service over HTTPS for the addresses of
a name, drops every address that is not on the Internet and passes a remaining
one to the binding. The name's owner can change the answer later, but not the
address that was checked. If a name has only refused addresses, the relay
answers 403.

- Refused are the private, loopback, link-local, shared (`100.64.0.0/10`),
  multicast and other special ranges of IPv4 and IPv6, IPv4 addresses inside
  IPv6, and what
  [Cloudflare gives](https://developers.cloudflare.com/cloudflare-one/networks/routes/reserved-ips/)
  to devices and to names with a route into a tunnel (`172.64.128.0/20` and
  `2606:4700:cf1::/48`). The IPv4 range is Cloudflare's default. If the account
  ever uses another public range for such names, refuse that one here.
- A tunnel route for a public address in the account's default network would
  still be reachable. On 2026-12-24 there was none. Before adding one, refuse
  its range here too.
- A hostname route of the account does not apply, because Gateway sees no name
  when the connection opens. Such a site opens from Cloudflare's network and not
  through the tunnel.
- Gateway's DNS policies do not apply either. Its network policies do.

Two rules outside the Worker were considered on 2026-12-24:

- A Gateway rule for the whole account that blocks private destinations for
  every source but the documented ones. The
  [Traffic Source](https://developers.cloudflare.com/cloudflare-one/traffic-controls/network-policies/#traffic-source)
  selector is in beta and has no documented value for Workers. An error in it
  would cut the owner's devices off from their own hosts.
- A
  [virtual network](https://developers.cloudflare.com/workers-vpc/configuration/vpc-networks/#select-a-virtual-network)
  without private routes. The documentation does not say whether it still
  reaches the owner's devices or public sites. It stays an option as a second
  barrier.

Unit tests cover aliases and names with both a public and a private address.
The rest needs a test on Cloudflare. Two observations
together show what happened to a plain HTTP request:

| Chrome's status | Gateway's network log | Meaning |
| --- | --- | --- |
| 403 | No connection | The relay refused the address |
| 502 | No connection | No answer from DNS, or the relay tried in vain |
| Any | A connection | The address was reached |

The
[log](https://developers.cloudflare.com/cloudflare-one/insights/logs/dashboard-logs/gateway-logs/#network-logs)
lists only connections that were established, so it does not show an attempt at
a silent address. The status does. A private server's own 403 looks like a
refusal to Chrome, and the log tells them apart.

Send the requests with `fetch(address, { mode: "no-cors" })` from a blank page,
because Chrome warns before it opens a page over HTTP. `network.start()` and
`network.stop()` in the `execute` script show the statuses. For HTTPS the relay
runs the same check, but Chrome reports `ERR_TUNNEL_CONNECTION_FAILED` for the
first two rows. Use a public wildcard DNS service that returns the address
written in the name, such as `10-0-0-1.nip.io` or `fd00--1.nip.io`.

1. Compare the ranges that lead into the account today with `publicAddress` in
   the [relay](../../runtime/network.mjs): tunnel and other private routes,
   device addresses and the addresses for names with a route. Each must be
   refused.
2. Open a name of each form, IPv4 and IPv6, that points to a public address. It
   must open and appear in the log. Otherwise the next steps prove nothing.
3. Open names of the same forms that point to an address of each refused range,
   also over HTTPS. Every plain request must give 403.
4. Open a name whose answer changes between a public and a private address. Wait
   more than 30 seconds and longer than the answer may be cached between two
   requests, because the guest keeps idle connections that long. Repeat until
   both the public site and 403 were seen. A name that changes back after a few
   seconds may never show the private address.
5. Open addresses without a name, and the owner's own hosts. The answer must be
   403. Chrome does not use the proxy for loopback and link-local addresses.
   They lead to the guest itself, which has no other way to a network.
6. Open public sites over IPv4 and IPv6, also sites behind Cloudflare. Workers
   may not
   [connect to Cloudflare's addresses](https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/)
   directly, but the binding may.
7. Read the log for the time of the test. It must list no connection from
   Lustret to a refused address. Its connections have the on-ramp `workers_vpc`.

The test passed on 2026-12-25 from 05:17 to 05:29 UTC (14:17 to 14:29 JST) with
release `7aee02c`:

| Step | Result |
| --- | --- |
| 1 | Every private range of the account that day is refused |
| 2 | Names of both forms opened public servers |
| 3 | 403 for 13 names, among them a real tunnel host and addresses of the private, shared, loopback, link-local, metadata, device and Cloudflare ranges. `ERR_TUNNEL_CONNECTION_FAILED` over HTTPS for the tunnel host |
| 4 | Two names with opposite answers, asked again after 127 seconds. One went from 200 to 403, the other from 403 to 200 |
| 5 | 403 for a private IPv4 and IPv6 address and two of the owner's hosts. No connection for loopback, link-local and metadata addresses |
| 6 | Four sites opened over HTTPS, among them `www.cloudflare.com` and one with only IPv6 |
| 7 | Only public addresses, all through the exit `internet` |

An earlier run of step 4 used names that change back after five seconds. All
eight plain requests reached the public server, so it showed no refusal.

The answers of plain HTTP sites had a `Cf-Team` header, which probably comes
from Gateway's HTTP proxy. The test covers the ranges of that day and no
sign-in.

An earlier version of this plan first connected a second Worker to a listener on
the private side, to show that the binding reaches it. The table makes that
unnecessary, because it also tells a refusal from an address that does not
answer. That test would have needed the deployment token outside a release.

Keep Gateway's TLS decryption off for this traffic. With it Gateway would read
what the browser exchanges with a site. Gateway's logs can still hold each
site's name and address, the URLs of plain HTTP requests and the start of such a
request that failed.

With CONNECT, protect a management host as a whole. The proxy cannot inspect
the path in the site's TLS connection. Enforce destination restrictions at
the point of connection and test aliases, redirects, re-resolution, private
ranges, loopback, link-local and metadata services. Account for guest-side
bypasses and connection coalescing. Avoid a blanket TLS interception policy.
Disallow caller-supplied tunnel IDs, raw proxy addresses and arbitrary ports.
A profile's lease must remain unique even if the requested exit changes.

For each route compare the DNS answer, actual connected address, exit
observed by a controlled destination, TLS result and application response.
Classify DNS, client TLS, upstream TLS, route, upstream HTTP, timeout and
unknown failures separately. A CONNECT success does not prove a successful
application request. Never replay a submission automatically through a
different route.

[Browser research](./)
