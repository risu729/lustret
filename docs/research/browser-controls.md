# Browser state, transfer and network controls

On 2026-12-21 JST, local Linux tests found three limits that matter when a
browser serves several tasks. Cookie removal can miss relevant cookies or clear
sibling sites. A download can finish ten seconds before the click returns. An
alternate proxy can remain in use after the preferred proxy recovers.

These are synthetic experiments. They used new profiles, isolated network
namespaces with no external route, and temporary keys. They excluded real
accounts, Pateat, cloud services and snapshots. The
[earlier local comparisons](local-controls.md) used different browsers and
samples.

## Check the measurements

From the repository root, run the
[offline checks](fixtures/browser-controls/verify.mjs) with Node.js 26.15.1.
They recompute the table values, verify test payload digests and check sample
counts and events. No browser or network is required.

```sh
node docs/research/fixtures/browser-controls/verify.mjs
```

[Trial tables](data/browser-controls/) retain synthetic observations in run
order. Times are milliseconds, sizes are bytes, 1 means enabled and 0 means
disabled in flag columns. Empty cells indicate inapplicable or unobserved
values. Medians use three observations each. Timing reflects the local observer,
including scheduling and event collection.

For the state, transfer and click experiments, start sandboxed headless Google
Chrome Stable 159.0.8154.112 on Linux amd64 as an unprivileged user. Use a new
regular profile per condition and run. Keep the Chrome DevTools Protocol (CDP)
on a private pipe. Verify the [test inputs](delivery-controls.md#test-inputs)
before isolation. Discard test keys, files and profiles after each run.

### Repeat the Chrome controls

Follow the [delivery setup](fixtures/delivery/README.md#prepare-the-inputs) and
stay in that directory in the same shell. The shared
[isolated runner](fixtures/delivery/isolated.sh) mounts the
[control scripts](fixtures/browser-controls/controls.py) read-only and
creates fresh private storage. Each invocation has a 95-second limit. Run
the series serially on an idle host. Keep output in a separate scratch
directory and discard it when finished.

```bash
set -eu
records=$(mktemp -d)
for run in 1 2 3; do
  for method in cookies storage; do
    ./isolated.sh "$chrome" "$method" >"$records/$method-$run.jsonl"
  done
  for method in blob attachment attribute; do
    ./isolated.sh "$chrome" "$method" "$scratch" >"$records/$method-$run.jsonl"
  done
  for arm in click short unpaced; do
    ./isolated.sh "$chrome" "$arm$run" "$scratch" >"$records/$arm-$run.jsonl"
  done
done
for method in trace-attachment trace-attribute; do
  ./isolated.sh "$chrome" "$method" "$scratch" >"$records/$method.jsonl"
done
```

The [storage probes](fixtures/browser-controls/state.py) print one marker
comparison per method. The
[transfer and click probes](fixtures/browser-controls/transfers.py) use a
[local HTTP server](fixtures/browser-controls/local_site.py) and print one
record per invocation. Compare the `report` field with the tables below. The
numbered click modes select the three orders in the click table. `click` uses
default settings, `short` supplies an explicit target timeout and `unpaced`
turns off input pacing. Compare event order, sample counts and content checks
separately from elapsed times. A timed-out invocation leaves that run
incomplete.

## What a site reset can reach

Use a child origin of a synthetic registrable domain. Seed 15 persistent cookie
markers by CDP. Set Secure, SameSite=None, a 2,400-second lifetime, path `/`
except for the nested marker, and explicit top-level site and ancestor bit for
each partitioned cookie. Verify name, domain, path, Secure, HttpOnly, SameSite,
partition key and persistence before and after the operation. Repeat the check
after a clean shutdown and restart.

The [storage table](data/browser-controls/storage.csv) records the marker sets
at each stage. In the `cookies` rows, call
[Storage.clearDataForOrigin](https://chromedevtools.github.io/devtools-protocol/tot/Storage/#method-clearDataForOrigin)
from a tab with either `cookies` or `all`. For the extension arm, install a
synthetic Manifest V3 extension with only `browsingData` permission and call
[chrome.browsingData.remove](https://developer.chrome.com/docs/extensions/reference/api/browsingData)
with the same child origin and only cookies. All four conditions, including the
untouched control, agreed across three trials and across restarts.

| Persistent markers | Count | Tab CDP, either setting | Extension |
| --- | ---: | --- | --- |
| Child host only, HttpOnly, nested path and same-site partition | 4 | Removed | Removed |
| Child with Domain attribute, subdomain of child, parent host, shared parent domain and sibling host | 5 | Kept | Removed |
| Child partition on a different site, shared parent and sibling partitions on the same site | 3 | Kept | Removed |
| Unrelated site and two third-party partitions under different top-level sites | 3 | Kept | Kept |

The control retained all 15. Extension cookie removal reached the registrable
domain. Tab CDP removed four even with `all`. Setting cookies through CDP does
not establish whether a website could set or send each cookie.

For the remaining rows, seed the same host on two ports and another hostname on
the first port. Use two loopback HTTP listeners. Write a persistent cookie, page
variable, sessionStorage, localStorage, IndexedDB record, CacheStorage response
and an inert service worker registration. Check record contents and response
bytes. Clear only the first origin. Compare the untouched control and both APIs
for each of two operations, three runs each. After the immediate check, close
the tabs and restart into new tabs.

| Operation | Immediate result | After restart |
| --- | --- | --- |
| Control | All seven markers present | Page variable and sessionStorage absent |
| Cookies only | Cookie gone on both ports of the target host. All six other markers present | Same cookie scope. Four persistent storage markers remain |
| localStorage, IndexedDB, CacheStorage and service workers | Also cleared sessionStorage. Cookie and page variable remain on target | Only the cookie remains on target |

The other host followed the control. Non-cookie data on the second port also
followed the control. A live page could write again. The tests did not restore
sessions, exercise competing tabs or delayed writes, clear HTTP caches or
permissions, stop pending submissions or revoke server sessions. The results
establish neither logout nor a safe default for deleting drafts.

### What Chrome's own delete button reaches

On 2026-12-23 UTC the [settings trial](fixtures/site-reset/) pressed the delete
button for `example.test` on `chrome://settings/content/all` in Chromium
159.0.8154.112. The dialog asked to delete data and permissions "for
example.test and all sites under it". Cookies, local storage, IndexedDB, Cache
Storage and service workers behaved alike. The two frames had no cookies,
because partitioned cookies need HTTPS.

| Seeded data | After deletion |
| --- | --- |
| `example.test`, `app.example.test` and `www.example.test` | Removed |
| Frame of `other.test` inside an `app.example.test` page | Removed |
| `other.test` as its own site | Kept |
| Frame of `app.example.test` inside an `other.test` page | Kept |
| sessionStorage in tabs that stayed open | Kept, also after a reload |
| Location permission of all three `example.test` hosts | Reset to ask |
| Location permission of `other.test` | Reset to ask |

The last row follows from the list. `other.test` appeared under `example.test`
through its embedded frame, and the
[page code](https://chromium.googlesource.com/chromium/src/+/refs/tags/159.0.8154.112/chrome/browser/resources/settings/site_settings/all_sites.ts)
resets permissions for every listed origin. The
[deletion code](https://chromium.googlesource.com/chromium/src/+/refs/tags/159.0.8154.112/chrome/browser/ui/webui/settings/site_settings_handler.cc)
does not mention the HTTP cache. The trial did not measure it, and it did not
test Google Chrome Stable or a page that writes during the deletion.

## Attachments and concurrent saves

Use
[browse 0.5.1](https://github.com/anomalyco/browse/tree/03878e2156992152473bb5ad8886de7d7aabb35c)
and its matching extension. Package a CRX with a disposable key, delete the key,
install the CRX externally and pair the fresh local relay with the resulting ID.
Verify extension origin, version, protocol 3 and connection. Send browser
operations over the private relay while listening for CDP events separately. The
nine primary batches ended with the extension still connected.

1. After startup, create two read-only local files from the
   [payload table](data/browser-controls/payloads.csv). Each file repeats the
   indicated unsigned byte. Use
   [upload](https://github.com/anomalyco/browse/blob/03878e2156992152473bb5ad8886de7d7aabb35c/rust/crates/browse-conformance/src/scenario.rs#L507-L521)
   on a file input with 32 MiB and on a button opening a chooser with 65,539
   bytes. The server received all 18 exactly once with matching sizes and
   SHA-256.
2. Map three tab frames to files containing 0, 129 and 8,388,645 bytes. Give
   them the same suggested name. Configure `Browser.setDownloadBehavior` with
   `allowAndName`, a clean directory and events enabled. Trigger the three
   clicks concurrently. Compare Blob links with the download attribute and HTTP
   attachments with and without that attribute. Keep the HTTP filename,
   disposition and payload unchanged.
3. Match
   [downloadWillBegin](https://chromedevtools.github.io/devtools-protocol/tot/Browser/#event-downloadWillBegin)
   to the initiating frame, then match its unique GUID to one completed progress
   event. Wait for every click reply and completion before checking each file.
   All 27 saves matched the frame, received byte count, file size, contents and
   digest, including the empty files. Each file passed fsync. Each HTTP file had
   a single GET.

[Saves](data/browser-controls/saves.csv) measure from dispatch of each batch.
Take the latest completion and latest reply separately in each batch, then the
median of each across three runs. `wallMs` ends after both signals, before fsync
and content verification.

| Method | Last completion | Last reply |
| --- | ---: | ---: |
| Blob with download attribute | 1,442 | 1,514 |
| HTTP attachment | 1,176 | 11,168 |
| Same attachment with download attribute | 982 | 1,056 |

One Blob reply and one attribute reply arrived before their own completion
events. A filename or successful click alone cannot safely identify a completed
save.

Two extra HTTP batches marked `trace` recorded page events. The plain links
produced three navigation requests, three starts, three loading stops and zero
commits. Replies followed each completion by 9,874, 9,924 and 9,814 ms in
file-size order. With the attribute there were no navigation events and the gaps
were 73, 60 and 47 ms. Both upload methods returned `via=copy` in these two
batches. The original nine did not record that field.

These tests used ordinary files. Attribution within one frame, cancellation,
restarts, download blocking, a read-only mount,
[FUSE and remote publication](files.md), Portal and MCP file transfer remain
separate checks. The
[upstream download issue](https://github.com/anomalyco/browse/issues/506) was
open at test time. The
[previous change](https://github.com/anomalyco/browse/pull/559) closed without
merging.

## When a click outlasts the download

In a separate experiment, [45 clicks](data/browser-controls/clicks.csv) used one
tab, five actions in rotating order, three fresh runs per setting. Serve a local
page with an inert button, a link to another HTML page, a link returning HTTP
204 and two links to the same attachment. Return 129 copies of byte 120 with
`Content-Disposition: attachment; filename="tiny.bin"`. Only one link has the
download attribute. Reload the initial page before each action.

Measure from just before dispatching the click. Record when the server receives
a beacon from a trusted click, the attachment GET, CDP navigation request,
start, commit and loading stop, download start and completion and the relay
reply. Check final page URL, frame, GUID and bytes. All 18 downloads matched.
The table shows median reply times.

| Action | Default | click timeout 1,500 ms | Input pacing off |
| --- | ---: | ---: | ---: |
| Button | 688 | 689 | 168 |
| New HTML | 671 | 669 | 176 |
| Attachment with download attribute | 570 | 565 | 218 |
| Plain attachment | 10,589 | 10,556 | 10,148 |
| HTTP 204 | 10,546 | 10,742 | 10,122 |

For plain attachments at default settings, median completion took 578 ms and the
median delay from completion to reply was 10,002 ms. The medians are
independent. Both plain attachments and 204 started navigation, stopped loading
and never committed a document. The button initiated no navigation. The new HTML
committed.

The
[click timeout](https://github.com/anomalyco/browse/blob/03878e2156992152473bb5ad8886de7d7aabb35c/rust/crates/browse-page/src/tools.rs#L214-L223)
controls target lookup. After
[dispatch](https://github.com/anomalyco/browse/blob/03878e2156992152473bb5ad8886de7d7aabb35c/rust/crates/browse-page/src/tools.rs#L393-L411),
the
[navigation wait](https://github.com/anomalyco/browse/blob/03878e2156992152473bb5ad8886de7d7aabb35c/rust/crates/browse-page/src/aftermath.rs#L43-L96)
compares start and commit history.
[Loading stop](https://github.com/anomalyco/browse/blob/03878e2156992152473bb5ad8886de7d7aabb35c/rust/crates/browse-cdp/src/lib.rs#L500-L505)
can
[clear pending navigation](https://github.com/anomalyco/browse/blob/03878e2156992152473bb5ad8886de7d7aabb35c/rust/crates/browse-page/src/page.rs#L1026-L1038)
while a start remains in that history. The
[development revision checked](https://github.com/anomalyco/browse/blob/638293a636a557b21f0cb4d4927cd0de6e593b20/rust/crates/browse-page/src/aftermath.rs#L43-L96)
used the same condition. Setting `OPENCODE_BROWSER_HUMAN_INPUT=off` in the
[input pacing](https://github.com/anomalyco/browse/blob/03878e2156992152473bb5ad8886de7d7aabb35c/rust/crates/browse-page/src/human.rs#L43-L50)
control reduced ordinary latency but left this wait intact.

The [Rust test](fixtures/browser-controls/navigation.rs) sent a navigation start
and abort to the upstream test tab, waited for pending navigation to clear, then
called the actual post-action wait.
[Single observations](data/browser-controls/navigation.csv) took 452, 1,251 and
10,000 ms for internal budgets of 450, 1,250 and 10,000 ms. No navigation took
76 ms and a committed navigation took 0 ms. All five returned without a pending
flag.

To repeat with Rust 1.99.0, copy the pinned source to a scratch directory.
Insert the test before the final closing brace of the test module in
`rust/crates/browse-page/src/aftermath.rs`. Use the upstream lockfile. The
original run kept only browse-core, browse-cdp and browse-page and checked that
every remaining dependency version, source and checksum matched the original
lock. With these dependencies cached, run from `rust/` in the scratch copy.

```sh
cargo test --locked --offline -p browse-page --lib synthetic_uncommitted_timing -- --nocapture
```

This evidence concerns one version and local pages. The wait occurred without
[HTTP 100 Continue](expect-continue.md), FUSE or any cloud client. Test
redirects, slow commits and subsequent same-frame navigation separately. Track
file completion, operation reply and readiness for the next action
independently. Retrying a click after an ambiguous timeout can repeat a
submission.

## Proxy fallback and UDP

The network experiments used headless Chrome for Testing 160.0.8195.19 with
Playwright 1.66.0 and Node.js 26.15.1. The
[reproduction scripts](fixtures/egress/) cover the pilot and two batches of 59
trials each. Start a new browser per trial with a test-only TLS certificate
trusted solely for its public key by that browser. Restrict local proxies to the
synthetic test destinations. The
[earlier cloud network probes](network.md#which-traffic-reached-the-handler)
used different clients and routes.

### Proxy selection after recovery

In a loopback-only namespace configure ordered HTTP proxies A and B without a
direct fallback. Disable QUIC for this comparison. Let the HTTPS response body
identify its proxy. Request one host, change A for a second host, restore A and
immediately request a third host in the same context. Check a fourth host in a
new context. Each main request used a fresh tab. The
[proxy table](data/browser-controls/proxy.csv) includes listener CONNECT counts
and refusals.

| Condition on A | During change | After recovery | Fresh context | Agreement |
| --- | --- | --- | --- | ---: |
| Healthy | A | A | A | 10/10 |
| Listener stopped | B | B | A | 10/10 |
| CONNECT refused with 502 | Failed | A | A | 10/10 |

The 502 came from the proxy itself.
[Chromium remembers failed proxies](https://github.com/chromium/chromium/blob/main/net/docs/proxy.md#L583-L638).
The experiment did not measure how long this lasted. The three preliminary
same-tab trials are separate. One recovery request after a 502 failed. Its
`timeout` label also covered unclassified errors, so the cause is unknown.

### WebRTC while HTTPS uses a proxy

Load the page through A. Create an RTCPeerConnection data channel using a silent
local STUN listener, create an offer and set its local description. Record ICE
gathering state and [Binding Request counts](data/browser-controls/stun.csv)
over 1.3 seconds. Check packet type and magic cookie. Compare loopback alone
with a pair of virtual interfaces on a private test link. Each cell gives trials
with received packets across both runs.

| Setup | First setting | Second setting |
| --- | --- | --- |
| Loopback only | Default QUIC 0/6 | QUIC off 0/6 |
| Virtual link | Default QUIC 6/6 | QUIC off 6/6 |
| Virtual link, QUIC off, temporary context | Default flags 8/8 | Restriction flag 8/8 |
| Virtual link, QUIC off, disposable persistent profile | Default preference 8/8 | Restricted preference 0/8 |

The temporary context used
`--force-webrtc-ip-handling-policy=disable_non_proxied_udp`. The persistent
profile set `webrtc.ip_handling_policy` to `default` or
`disable_non_proxied_udp` and checked the stored setting after shutdown. Compare
within rows because the contexts differ. The flag had no effect in a
[later trial](network.md#what-chrome-sends-around-its-proxy) either, which also
tested the
[managed policy](https://github.com/chromium/chromium/blob/main/components/policy/resources/templates/policy_definitions/WebRtc/WebRtcIPHandling.yaml)
and a flag that works. No call, media permission or public network was involved.

### Sites advertising HTTP/3

A local HTTPS server on the virtual link advertised HTTP/3 on the same port with
Alt-Svc. Open the host three times, close each connection and leave 200 ms
between navigations. Count UDP datagrams of at least 1,200 bytes with QUIC v1
long headers at a silent listener. Distinguish direct and proxied HTTPS by
response body and count requests separately from page loads.

[Direct HTTPS with default QUIC](data/browser-controls/alt-svc.csv) produced
these datagrams in 8/8 trials. Direct with QUIC disabled and both HTTP proxy
conditions each produced them in 0/8. Every trial loaded all three pages over
HTTP/1.1. The results agree with
[Chromium's proxy check](https://github.com/chromium/chromium/blob/59020342a565c71de032a806b22aacd3195dac66/net/http/http_stream_factory_job.cc#L874-L885).
They establish neither an HTTP/3 session nor a guarantee about WebTransport,
proxy bypass, public source addresses or Cloudflare traffic handling.

[Browser research](./)
