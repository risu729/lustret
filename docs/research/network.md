# Browser egress and relay placement

Cloudflare Containers tests, 2026-12-14 and 15 JST. They used controlled
destinations. The later look at
[Lustret's exit](#how-sites-receive-lustrets-exit) used public sites. The
results apply to the tested transports and deployment. End-user IP addresses,
routes, credentials and logs are excluded.

## Which traffic reached the handler?

On Linux standard-1, register
[outbound handlers](https://developers.cloudflare.com/containers/configuration/outbound-traffic/)
for HTTP and HTTPS. Independently vary direct Internet availability. For each
family, compare a hostname and a previously resolved address. Verify the
protocol and exit at the receiving end. The probes used TCP DNS for example.com,
STUN over UDP and python3-aioquic 1.2.0 with an owned HTTP/3 endpoint.

| Configuration | HTTPS over TCP | TCP DNS | STUN | HTTP/3 |
| --- | --- | --- | --- | --- |
| Direct, Internet enabled | Direct IPv4 and IPv6 | Both answered | Both answered | Both 200 |
| HTTP and HTTPS intercepted, Internet enabled | Worker | Both answered | Both direct | Both direct |
| Same interception, Internet disabled | Worker | Both failed | Both failed | Both failed |
| Restricted CONNECT relay, Internet disabled | Explicitly proxied request succeeded, direct failed | Both failed | Both failed | Both failed |

A synthetic DNS response can coexist with a blocked connection. Test the
destination. A forced Chrome QUIC attempt failed even in the direct control, so
the QUIC conclusion comes from the independent client. A successful HTTP handler
alone cannot establish a complete egress restriction.

### HTTPS interception and CONNECT

The intercepted HTTPS test terminated TLS. A client without the test CA rejected
the certificate. With the test CA in a disposable Chrome trust store, an owned
endpoint could observe scheme, host, method, path, query, a synthetic header,
body length and cookie presence. Chrome WSS and Node WS received
acknowledgements. A request log cannot reconstruct tab selection, cached
navigation, SPA transitions or MCP failures. Keep timing and coarse outcome
counters at the relevant layer. Never retain headers, cookies, query values or
bodies in routine traces.

An HTTP proxy's successful CONNECT response establishes a TCP tunnel. The
browser then negotiates TLS with the site. The test used a dedicated WebSocket
to carry that tunnel to a Worker and
[Workers VPC](https://developers.cloudflare.com/workers-vpc/configuration/vpc-networks/).
The TCP binding did not start site TLS. Ordinary HTTP needs separate handling.
Bound the permitted destinations, internal address access, outstanding bytes,
deadlines and cancellation on both ends.

### Interpreting WARP and virtual network choices

A selected virtual network, a DNS answer, a successful tunnel status and the
exit visible to an origin are four different observations.

- In a Linux container, WARP registration and network selection could be read
  back. The connection action returned success but status stayed disconnected,
  with packet filter application errors. Trace indicated neither WARP nor
  Gateway, and UDP traffic remained direct. Proxy mode was unavailable for that
  account type. This is a failed trial on one setup.
- With a virtual network carrying an IPv4 default route, an IPv4 echo matched
  the explicit tunnel. An IPv6-only target still used the default Cloudflare
  IPv6 exit. The explicit tunnel returned destination unavailable. For a
  required exit, fail closed if the tunnel is unavailable. Forcing the guest to
  IPv4 cannot control a later hostname lookup by the Worker.
- A temporary hostname route was tested before creation, during propagation,
  once active and after removal. With the hostname intact, both a default
  network binding and an explicit default virtual network matched the tunnel for
  HTTPS fetch and HTTP over TCP once active. Both reverted after removal. Fresh
  requests initially retained the prior path in both transitions. The explicit
  tunnel served as the stable control. This says nothing about unrelated
  hostnames.
- A client-side Split Tunnel exclusion selects the device's local path. An
  in-tunnel deny policy has a different effect. Check the routes and Access
  targets for every virtual network. One private host needed an explicit target
  on the second network even though the default route already reached its
  network. Verify disjoint CIDR exclusions by testing the addresses just inside
  and outside every boundary. A gap in an exclusion list can send an unrelated
  range toward the network's default route.

## Blocking destinations in Gateway for one virtual network

Lustret passes the name of a site to the binding, so that Gateway resolves it
and the account's hostname routes apply. Gateway then has to block private
addresses. Before that change the question was whether it can. The documentation
says that Gateway's network policies apply to `cf1:network`, but not whether the
Virtual Network selector matches Workers VPC. It does, as a trial in the running
private Worker showed on 2026-12-28 UTC.

The Worker had a second binding, `cf1:vnet:<ID>`, to a temporary virtual network
without routes. A temporary policy blocked the four addresses of `dns.google` on
that network only. A
[probe](https://github.com/risu729/lustret/blob/51cdde90100c468fd41e266d4ae1c827b0159142/runtime/gateway-trial.mjs)
connected to port 443 of `dns.google` and of Quad9, each by name, by two IPv4
and by two IPv6 addresses, and waited for a TLS handshake:

| Through | To | Before the policy, 13:26 | Two minutes after it, 13:33 |
| --- | --- | --- | --- |
| The temporary network | `dns.google` | 5 of 5 | 0 of 5 |
| The temporary network | Quad9 | 5 of 5 | 5 of 5 |
| The default network | Both | 10 of 10 | 10 of 10 |

- A policy on destination addresses also stops a connection by name.
- `connect()` succeeds for a blocked destination too, and the stream then ends
  without a byte after 8 to 26 ms. Gateway
  [opens a connection before it applies a policy](https://developers.cloudflare.com/cloudflare-one/traffic-controls/order-of-enforcement/#filter-tcp-syn-packets-with-cloudflare-network-firewall).
  An open connection therefore does not show that a site was reached.
- A name with a hostname route left through its tunnel from the temporary
  network as well, according to Gateway's log.
- Gateway's DNS log has both names at the time of the second round, with the
  decision `allowedOnNoPolicyMatch`. The account's DNS policies therefore apply
  to a connection by name. No name of a blocking policy was tried.

That trial did not try private addresses. The network, the policy and the
binding were temporary.

### Private addresses

On 2026-12-29 UTC a second
[probe](https://github.com/risu729/lustret/blob/96c134dfef5846c60e7520806dbbfcf3a51b54ec/runtime/gateway-probe.mjs)
in the private Worker connected to a public site and to private targets, before
and after the policy that now blocks private addresses on every virtual network:

| Network | Target | Before the policy, 04:57 | After it, 05:10 | Gateway's log after it |
| --- | --- | --- | --- | --- |
| Each of the three | Public site | Answered | Answered | Allowed |
| Default | Private host | Failed | Failed | Blocked by the policy |
| Two others | IPv4 loopback | One answered | None answered | Blocked by the policy |
| Two others | The same as an IPv4-mapped IPv6 address | Failed | Failed | Blocked by the policy |
| Two others | Public name that resolves to the loopback | One answered | None answered | Blocked by the policy |

- The log had one row for each of the seven private connections, all with the ID
  of the policy. Only that proves a block.
- The Worker cannot tell a block from another failure. A blocked connection
  ended with an error, ended without a byte, or stayed silent for the four
  seconds of the probe. The same target changed between these.
- Older policies already blocked a part of the targets before 05:06.
- No other private IPv6 address was tried, neither unique local nor link-local.
  The policy covers those ranges, but no host in them would answer. Gateway logs
  only connections that open, so such a test would show nothing.

## What Chrome sends around its proxy

On 2026-12-24 UTC a [local trial](fixtures/transports/) ran headless Chrome
Stable 159.0.8154.112 on a virtual link with direct UDP and TCP available. It
prepares [issue 23](https://github.com/risu729/lustret/issues/23), an option
that turns off traffic Lustret cannot relay. The owner asked for the trial only.
The option is not built and waits for a real use case. All three runs gave the
same results. The sites asked for HTTP/3 from the first request on.

| Setup | Page | WebSocket | WebTransport | STUN over UDP |
| --- | --- | --- | --- | --- |
| No proxy | HTTP/3, direct | Direct | Direct | Sent |
| No proxy, policy `QuicAllowed` false | HTTP/1.1, direct | Direct | Direct | Sent |
| HTTP proxy, as in the guest | HTTP/1.1, proxy | Proxy | Failed | **Sent** |
| Proxy and `--disable-quic` | HTTP/1.1, proxy | Proxy | Failed | **Sent** |
| Proxy and `--force-webrtc-ip-handling-policy` | HTTP/1.1, proxy | Proxy | Failed | **Sent** |
| Proxy and `--webrtc-ip-handling-policy` | HTTP/1.1, proxy | Proxy | Failed | None |
| Proxy and preference `webrtc.ip_handling_policy` | HTTP/1.1, proxy | Proxy | Failed | None |
| Proxy and policy `WebRtcIPHandling` | HTTP/1.1, proxy | Proxy | Failed | None |

The WebRTC settings all had the value `disable_non_proxied_udp`.

- **The proxy setting alone** already moves pages from HTTP/3 to HTTP/1.1 and
  stops WebTransport. Of the transports tested only the UDP traffic of WebRTC
  went around it.
- **One managed policy**, `WebRtcIPHandling`, stopped that UDP traffic. A page
  cannot change it. The flag with `force` in its name had no effect, which
  explains the
  [earlier failure](browser-controls.md#webrtc-while-https-uses-a-proxy).
- **Calls** then need a TURN server over TCP or TLS. Chrome still asked the
  proxy for both. A connection between two peers of the same page failed. At
  that time Lustret allowed only ports 80 and 443, so many TURN servers were
  unreachable.
- **`QuicAllowed` false** did not stop WebTransport without a proxy.
- **A proxy exclusion** for one host sent its WebSocket and WebTransport
  directly, also with both policies set.
- **A stopped proxy** failed the page with `ERR_PROXY_CONNECTION_FAILED`. Chrome
  did not try the direct route.
- **DNS** queries for the names of TURN servers still left, also with the
  policy. A page chooses these names, so it can send data to a DNS server that
  way. No other name was looked up with a proxy, except the excluded host. An
  earlier version of the trial also saw a query for a `preconnect` hint.
- **Loopback and link-local addresses** go around the proxy by
  [Chrome's own rule](https://chromium.googlesource.com/chromium/src/+/HEAD/net/docs/proxy.md#implicit-bypass-rules).

IPv6 is still open, because the kernel of the test machine had none. Issue 23
asks for it, so test it before building the option. The servers were synthetic.
These settings bind Chrome only. Other processes in the guest could still
connect. The guest has no direct Internet access today, so none of this traffic
leaves it with or without the option.

## How sites receive Lustret's exit

On 2026-12-25 at 13:56 UTC `challenges.cloudflare.com` refused the script of
Turnstile in the deployed browser: status 403 and "Sorry, you have been
blocked". Every site with Turnstile would then show a broken box, also to a
person who takes over.
[Issue 124](https://github.com/risu729/lustret/issues/124) asked what refuses.
On 2026-12-26, seven new tasks asked only for public pages:

| Tasks | Script of Turnstile | connpass.com |
| --- | --- | --- |
| 4, at 00:15 to 00:25 UTC | 200 in 19 of 19 | 403 in two tasks, the page in two |
| 3, at 13:53 UTC | 200 in 12 of 12 | The page in all, after a check that solved itself |

All left through the account's virtual network, with addresses from the shared
IPv4 pool of Cloudflare. The address can differ between tasks, and between two
sites of one task. The deployment and the account were the same when
connpass.com refused and when it answered, so we assume that the reputation of
the address decides, not a rule of the account. Nobody has seen the refusal of
2026-12-25 again, so its cause is not proven.

The exit stays as it is. On Zenn the box of Turnstile appeared at 09:28 UTC on
2026-12-26, wanted a tick and gave no token by itself. A person can try that in
a [takeover](takeover.md). Nobody has tested yet whether it passes. If a site
that the owner needs refuses the exit again and again, the choices are a network
of the owner's own for that task, or the Container's direct Internet access,
which must not reach private hosts. Each needs the owner's decision. Do not open
one task after another to get a better address.

### When x.ai refused the sign-in

[Issue 240](https://github.com/risu729/lustret/issues/240) recorded that the
sign-in of `accounts.x.ai` ended differently on each exit on 2026-12-31. On
2027-01-02 at 15:34 UTC a new task per exit asked once for public pages of the
site, `/sign-in` with a `fetch` from the site's own `robots.txt`, so that no
form opened. It started no sign-in.

| Exit | 2026-12-31, in a sign-in | 2027-01-02, pages only |
| --- | --- | --- |
| `default` | Turnstile appeared, and each tick ended in "Verification failed" | 200 for `robots.txt` and `/sign-in` |
| Second network | "Sorry, you have been blocked" after choosing an account and reloading, twice | The same |
| Third network | "Sorry, you have been blocked" | The same |

All three answers of `/sign-in` were the real page of the same length, without
the `cf-mitigated` header that
[marks a challenge](https://developers.cloudflare.com/cloudflare-challenges/challenge-types/challenge-pages/detect-response/).
`x.ai` itself answered too.

- **No exit was refused for these public pages.** So a lasting rule against an
  address or its network is unlikely, unless it covers only the later steps of a
  sign-in or only real page loads. The blocks of 2026-12-31 came during a
  sign-in, and this was one request two days later.
- **What refused is not known.** Cloudflare
  [names several causes](https://developers.cloudflare.com/waf/troubleshooting/faq/)
  for its block page: many requests in a short time, traffic that looks
  automated, or an address on a public list. Only the owner of the site can look
  up the reason, by the Ray ID on the page. The second network was blocked twice
  within six minutes and the other attempts were on the same day, which fits the
  first two, but that is a guess.
- **The browser gave itself away on every exit**, because
  `navigator.webdriver` was `true`. That has
  [changed since](bot-signals.md#navigatorwebdriver), and nobody has tried x.ai
  again.

So no exit can be recommended for x.ai. If a sign-in there is needed, try it
once on `default`, and let the owner tick the box on the
[takeover page](takeover.md). Nobody has tested whether that passes. After a
block page stop for the day, do not change the exit and try again, and note the
Ray ID.

## Where a task runs

A Durable Object stays near where its first request came from, and
[its Container](https://developers.cloudflare.com/containers/concepts/placement/)
starts close by if there is room and the image is there. An agent calls Lustret
from servers in North America. In the 24 hours before December 30, 13:38 UTC,
Cloudflare's metrics had every sample of Lustret's Containers there, and every
request to a task. Most sites that the owner uses are in Japan, so each request
to them crossed the Pacific. Measured that day in tasks with an exit in Japan, a
connection took about 1.0 s and the first byte about 1.35 s, and Pateat's
timings had 19 to 24 s of waiting for pages in one login.

`open_session` therefore creates each task with the
[location hint](https://developers.cloudflare.com/durable-objects/reference/data-location/#provide-a-location-hint)
`apac-ne`. It is no guarantee, neither for the object nor for the Container. The
scheduling policy that Lustret uses takes no region for Containers. On the
`default` exit a site can see another country than before. If a Container still
starts in America, the check of each of its connections crosses the Pacific.

The two objects that all tasks share, `Browsers` with the list of profiles and
`Transfers` with the links to files, were in Newark and Chicago. They have the
same hint since December 31. It counts only when an object is first used, so
both got a new name. The rows of `Browsers` are copied once by hand. The old
objects stay with theirs, so a release from before that day would bring back an
outdated list. Recludat
[moves its `VaultState`](https://github.com/risu729/recludat/blob/main/docs/design.md#responsibilities),
also in Newark until then, in the same way. After the releases `Browsers` ran in
Tokyo, `Transfers` and `VaultState` in Osaka.

## Public WSS versus intercepted WS

In each configuration, alternate two routes to the same handler, authorization
and destination. Four batches of six pairs, dropping the first pair per batch,
left 20 pairs. Each socket carried a fresh site TLS connection, a 64-byte
response and then 1 MiB over the same connection. Median ms, public →
intercepted. Columns are cumulative except the 1 MiB increment. Different
deployments used different images and placements.

| Policy and exit | Open | TLS | 64 B | Next 1 MiB | Total | Intercept faster overall |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| default, tunnel | 40 → 11.2 | 808.95 → 746.5 | 1120.7 → 1111.15 | 998.5 → 963.75 | 2101.85 → 1981 | 15/20 |
| durable_object, tunnel | 20.45 → 10.75 | 367.3 → 345.1 | 465.2 → 492.7 | 375.6 → 366.85 | 842.15 → 885.2 | 9/20 |
| durable_object, network | 33.35 → 11.65 | 87.05 → 87.5 | 125.7 → 103.05 | 143.8 → 68.7 | 288.5 → 184.7 | 15/20 |

Echo-only controls gave 87.6 → 11.5 ms open and 14.45 → 12.4 ms for ten small
round trips on default. For durable_object the corresponding pairs were 60.15 →
8.75 and 11.8 → 20.05. The upgrade consistently improved. Full site latency
could increase.

A separate default/basic Node 22 Alpine trial with direct Internet disabled
completed a socket upgrade, 1 MiB echo, then a TLS transfer through the
restricted relay. An initial instance assignment error and one timeout preceded
success. These are API experiments. See
[kogane transport](https://github.com/risu729/kogane/issues/1976) for the actual
collectors.

## Scheduling is a separate migration

Compare
[scheduling policies](https://developers.cloudflare.com/containers/guides/migrate-to-durable-object-scheduling-policy/)
separately from the relay. Account for a new application, Durable Object class
and namespace. Check instance size, placement and concurrency caps
independently. A
[location hint](https://developers.cloudflare.com/durable-objects/reference/data-location/)
on first resolution does not move an existing object or constrain
[container placement](https://developers.cloudflare.com/containers/concepts/placement/).
Record the actual location if available and mark missing data unknown. Ingress
colo is a different observation.

A stable ID can serialize work. Unique run IDs require a separate shared
admission limit. For multiple deadlines store the pending events and arm the
earliest [alarm](https://developers.cloudflare.com/durable-objects/api/alarms/).
One object has one alarm slot. The handler must persist its next deadline and
tolerate repeat delivery. Do not replace a pending alarm on every constructor
call. Recheck pending work after external I/O. Waking the object cannot restore
an in-memory browser. See
[the scheduling discussion](https://github.com/risu729/kogane/issues/1977).
