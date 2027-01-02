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

### The files in the guest

`/files/in` and `/files/out` in the guest are plain folders on the disk of its
Container. [One program](../../guest/supervisor/src/bin/files/main.rs) carries
files between them and the bucket. Each
[order](../../runtime/sync.ts) starts it anew, and it ends after it. It asks
a name that only the Container's HTTP intercept knows. The
[Worker](../../runtime/guest-files.ts) answers from an R2 binding and
puts the prefix of the task before every key. The intercept fixes the task, and
the guest holds no storage key.

- `in/` is for uploads. Before a script the task gets every file whose link it
  has given out and that is not here yet. A link without an upload costs one
  question each time. A file that arrives while a script runs is there for the
  next one. A change that a script makes in `in/` never reaches the bucket.
- `out/` is Chrome's download folder. Scripts can also save there and attach
  files from both. After a script, on `status` and before a save the program
  sends every file there that is new or has changed since it was sent. It
  compares the inode, the size and both times. A file that changes while it is
  sent waits for the next time. A read-only file is sent like any other. Links,
  folders and pipes are not, and they are deleted with the browser.
- Chrome renames a download once it is complete, and first writes to
  `.com.google.Chrome.*` and `*.crdownload`. Selkies does the same with
  `.selkies-upload-*`. The program skips these names. No download events are
  needed for this, so the task does not know which tab started a download.
- A file of up to 32 MiB goes in one request. A longer one goes as an R2
  multipart upload in parts of 32 MiB. At most six requests run at once. One
  that fails or stands still for a minute is sent once more. A file is read in
  pieces, so its size does not decide how much memory this needs.
- The program tells what has become of each file as soon as it knows, so one
  large file does not hide the others.
- The task [records](../../runtime/files.ts) a file only if the bucket has it
  with the size and ETag that the guest reports. A file that changes later gets
  a new ID.
- After a script the reply waits up to 20 seconds for this. A larger file
  appears in a later `status`. If it is still being sent then, `status` does not
  wait for it. Only the log tells that a file could not be stored, and the agent
  gets no reason.
- A download does not keep the browser open. A long one needs `keepOpenMinutes`.
  Nothing is sent before it is complete. Before a save the runtime waits up to
  two minutes for the last files. It does the same when a task without a saved
  profile is closed. What is not stored by then is lost, but the profile is
  saved.
- The next browser of the same task gets its files back from the bucket while
  Chrome starts. Its first script waits up to a minute for them. A file that
  failed or came too late stays on the list of the task, and is tried again
  before the next script if it failed.
- A download with the name of an earlier one becomes `name (1).pdf`, as in an
  ordinary Chrome. [Until this change](#downloads-with-the-same-name) it
  replaced the earlier file. That can still happen after a restart of the
  browser, if the earlier file is not back on the disk yet. What a script saves,
  such as a screenshot, and what the owner sends on the screen page still
  replaces a file of the same name.
- Once Chrome has ended, the program deletes everything in both folders. There
  is no save without that, so that no copy of the disk has files of a task.
- A task may write 20 GiB in total. A rename counts again, and so does a part
  that is sent twice. A file that no longer fits is refused before its first
  part. One task lists 100 files, the first ones by name. Others are not stored,
  and one that was on the list before loses its ID. Everything in both
  folders also has to fit on the disk of the Container, which has 16 GB.
- A name can have 255 bytes, which is the limit of Linux. That is 85 letters of
  Japanese. Chrome saved no download with a name of more than 244 bytes.
- The files and all records of a task are deleted a day after it ends. A task
  that nobody ends could go on for a day, so there it takes two days from the
  last save. The parts of an upload that was cut are not files yet. R2 deletes
  them
  [after seven days](https://developers.cloudflare.com/r2/buckets/object-lifecycles/).

The [local run](lustret.md#building-the-worker) uses real Chrome against the
local R2 of the Workers runtime. It downloads 40 MB in two parts and compares
the SHA-256 after the task has ended. It also saves a screenshot, attaches it
and an upload to a page, does that again in the next browser of the task and
looks for files in the copy between the two. The checks do not cover a real
Cloudflare Container, where neither the speed nor the longest possible request
has been measured.

#### Downloads with the same name

On 2027-01-02 UTC a page in the deployed Lustret offered two Blobs as
`report.txt` in one script. Only the later one was left, and the reply did not
tell. After another one in the next script, the ID of the earlier file was
unknown and its link gave 404. The cause was `Browser.setDownloadBehavior` with
`allow` and a path, which makes Chrome replace the file. Two tasks never mixed.

The owner chose to let Chrome pick the names. A
[policy](../../guest/policies.json) now sets the folder, and the command says
`default`. Local trials on the same day with Chrome Stable 159.0.8154.112 in
Xvfb, fresh profiles and loopback sites showed what this needs:

| Setting | Observation |
| --- | --- |
| Policy `DownloadDirectory` only | Files stay apart. Without a click the page can save one file, because `--deny-permission-prompts` refuses the others |
| And `Browser.setDownloadBehavior` with `default` | All files arrive. Over plain HTTP each one stays an `Unconfirmed *.crdownload` until somebody confirms it in Chrome |
| And policy `InsecureContentAllowedForUrls` for `http://*` | Those from a page over plain HTTP arrive. One over plain HTTP from an HTTPS page does not |
| And `--disable-features=TreatUnsafeDownloadsAsActive` | All arrive. A script over plain HTTP still does not run in an HTTPS page |

The policy for every site, `*`, would also let such scripts run. The feature has
no public documentation, so an update of Chrome can drop it. The
[local run](lustret.md#building-the-worker) covers downloads from a page over
plain HTTP, but has no HTTPS site.

Chrome still holds back some files that arrived with `allow`. Of 21 types of
files from an HTTPS page, among them `.exe`, `.jar` and `.deb`, only `.crx` did
not arrive, also with Safe Browsing off. The trials do not show whether Chrome
could ask Safe Browsing about the others. A file that is held back is not in
`files`. The owner can confirm it on the screen page, and the description of
`execute` tells the agent to ask for that.

The names have to be a little shorter. One of 240 bytes worked twice. With one
of 244 bytes only the first file was left.

#### The earlier mount

From 2026-12-16 until this change both folders were FUSE mounts of TigrisFS,
which spoke S3 to the Worker. The
[text of that time](https://github.com/risu729/lustret/blob/c6763ac/docs/research/lustret-files.md#the-file-mount)
has the details. It could send a download while Chrome still wrote it. Uploads
are limited to 100 MB and most downloads are small, so this did not outweigh its
cost:

- Every look for a name could ask the storage. On 2026-12-25 UTC a screenshot
  into `out/` took about 8.5 seconds in the deployed Container.
- On the same day every save hung for minutes in one Container, and browse with
  it. A process that waits for a mount without an answer cannot even be killed.
  The runtime then had to watch both mounts during every script.
- It needed a patched Go program, `/dev/fuse` and a part of the S3 protocol in
  the Worker.

### Links for the client

`create_upload` and `create_download` return a link with 256 random bits from
[`transfers.ts`](../../runtime/transfers.ts). The bytes never pass through the
model or the MCP reply. An agent sends or fetches them with any HTTP client, for
example `curl`. Such a client has no login, so whoever has the link can use it.
These choices are open to change:

- The links use a public host of their own without an Access application. The
  host serves nothing else.
  **The owner must approve this host before it exists.**
- One object finds and issues every link, so a flood of guesses could block both
  tools. The Worker answers 404 to a request without the form of a link.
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
  collide.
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
| Forwardable HTTP, HTTPS and WebSocket connections | Prefer the configured path, keep end-to-end TLS and have Gateway check the destination. Include frames and background requests. | Only try an allowed alternate route for a public destination after confirming a routing failure before the operation was sent. Never retry a denial, certificate error, site error or uncertain submission that way. |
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
knows. The [Worker](../../runtime/network.ts) passes the destination as
Chrome named it to the binding of the
[network](https://developers.cloudflare.com/workers-vpc/configuration/vpc-networks/)
that the task uses. TLS stays between Chrome and the site. For plain HTTP the
proxy adds no header.

- Gateway resolves the name. The account's DNS policies, its network policies
  and its hostname routes therefore apply. A hostname route wins over the
  network that the task has chosen.
- The Worker checks neither names nor addresses nor ports. It refused private
  addresses, the owner's hosts and other ports until 2026-12-28. The owner
  dropped that for one [rule in Gateway](#refusing-private-destinations), and
  wants their own public apps to open. Those must keep their own login.
- Chrome learns that a tunnel is open only after the binding reports the
  connection as opened. Gateway does that
  [before it applies a policy](network.md#blocking-destinations-in-gateway-for-one-virtual-network),
  so a blocked site looks to Chrome like one that closes the connection. Only
  Gateway's log tells the two apart. The Worker waits 15 seconds. After a
  refusal or a failure Chrome tries no other route.
- Each side sends at most 256 KiB that the other has not passed on yet.
  Otherwise a large upload to a slow site would fill the memory of the Worker. A
  guest that ignores this loses the connection. One Worker isolate accepts 200
  connections.
- Chrome gets a site's last answer even if it is still sending. A broken
  connection stays broken and does not look like a complete answer.
- The end of Chrome's side ends the whole connection, also if the site is still
  sending. Chrome never closes only one direction. A program that does so would
  lose the rest of the answer.
- The proxy waits up to 20 seconds to reach the Worker, and then as long for its
  answer about a site. It sets no limit on the answers to managed Pateat. Each
  request of managed Pateat has a connection of its own. An idle one can close
  just as the next request arrives, and a post cannot be sent twice.
- Chrome's own loopback exception stays, because the browse extension talks to
  its relay there.
- Direct Internet access stays off for now, so QUIC and WebRTC do not work. The
  accepted direct route for them in the table above needs the trial on
  Cloudflare first.
- Chrome 159 asks before it opens a public site over plain HTTP. A script cannot
  answer and got `ERR_BLOCKED_BY_CLIENT`. The policy `HttpsOnlyMode` turns that
  off. Chrome still tries HTTPS first and marks the page as not secure.

The [local run](lustret.md#building-the-worker) sends an HTTP request, a 3 MB
upload and its echo and one WebSocket from Chrome through this path to a
stand-in for the virtual network. It covers neither HTTPS nor a real network.
The [proxy's tests](../../guest/supervisor/src/network/tests.rs) cover the
tunnels of HTTPS, without TLS and Chrome.

#### Refusing private destinations

One network policy in Gateway blocks private addresses on every virtual network
of the account. It matches the address that Gateway connects to, so a public
name that points to a private address is blocked as well, whatever its owner
changes in between. Lustret has no second check. The owner accepted that on
2026-12-28.

- The policy has to cover the private, loopback, link-local, shared
  (`100.64.0.0/10`), multicast and other special ranges of IPv4 and IPv6, also
  IPv4 addresses inside IPv6, and the addresses that
  [Cloudflare gives](https://developers.cloudflare.com/cloudflare-one/networks/routes/reserved-ips/)
  to devices. Names with a route into a tunnel get an address of
  `2606:4700:cf1:4000::/64` or `172.64.128.0/20` first. Those must stay open, or
  such a name does not open.
- An exception for the owner's devices must not match Workers.
- A tunnel route for a public address that leads to a private host stays
  reachable. Cover its range too before adding one.
- Gateway opens a connection before it applies the policy. A private host behind
  a default route therefore still sees a connection that carries no data. A
  firewall at the tunnel's host can stop that.

To test it, open public names that point to an address of each kind, IPv4 and
IPv6, such as `10-0-0-1.nip.io` or `fd00--1.nip.io`, and the same addresses
without a name, once through each network. Names of the same forms that point to
a public address must open. Otherwise the test proves nothing. Gateway's
[network log](https://developers.cloudflare.com/cloudflare-one/insights/logs/dashboard-logs/gateway-logs/#network-logs)
must show each private connection as blocked by this policy. It lists only
established connections, so use addresses where something listens. Also open a
name with a hostname route. It must open if it leads to a public site, and be
blocked if it leads to a private host. Chrome does
not use the proxy for loopback and link-local addresses without a name. They
lead to the guest itself, which has no other way to a network.

##### The earlier check in the Worker

Until 2026-12-28 the Worker resolved each name with Cloudflare's public DNS
service, dropped every address that is not on the Internet and connected to a
remaining one. It allowed only ports 80 and 443 of public names and refused the
owner's own hosts. The guest then got 403. DNS policies and hostname routes did
not apply, because Gateway saw no name.

Its test passed on 2026-12-25 from 05:17 to 05:29 UTC (14:17 to 14:29 JST) with
release `7aee02c`. The steps are in the
[text of that time](https://github.com/risu729/lustret/blob/b69f09aeae26bffc6aae8f6f3dd5a47b7aa070ca/docs/research/lustret-files.md#refusing-private-destinations):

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

Keep Gateway's TLS decryption off for this traffic. With it Gateway would read
what the browser exchanges with a site. Gateway's logs can still hold each
site's name and address, the URLs of plain HTTP requests and the start of such a
request that failed.

With CONNECT, protect a management host as a whole. The proxy cannot inspect
the path in the site's TLS connection. Enforce destination restrictions at
the point of connection and test aliases, redirects, re-resolution, private
ranges, loopback, link-local and metadata services. Account for guest-side
bypasses and connection coalescing. Avoid a blanket TLS interception policy.
Disallow caller-supplied tunnel IDs and raw proxy addresses.
A profile's lease must remain unique even if the requested exit changes.

For each route compare the DNS answer, actual connected address, exit
observed by a controlled destination, TLS result and application response.
Classify DNS, client TLS, upstream TLS, route, upstream HTTP, timeout and
unknown failures separately. A CONNECT success does not prove a successful
application request. Never replay a submission automatically through a
different route.

[Browser research](./)
