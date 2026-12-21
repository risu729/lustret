# Diagnosing a ten-second upload delay

On 2026-12-15 JST a file close appeared fast while the remote object took over
ten seconds to appear. We varied the response to `Expect: 100-continue` and held
the file and client constant. See
[workerd 7842](https://github.com/cloudflare/workerd/issues/7842) and the
[mount results](files.md).

## Determine which hop waits

1. Use a disposable HTTP/1.1 destination that consumes a fixed body and returns
   its digest. Record connection time, header send, every response status line,
   body send and final digest. Never use authentication material as the test
   body.
2. Compare a handler that reads the body and one returning `fetch(request)`. Use
   a different destination for forwarding. Include direct requests from the same
   guest before registering HTTP and HTTPS interception.
3. Send `hello` with and without Expect. Repeat with 4 MiB. Vary the client wait
   independently of the server. Observe whether the extra time follows the
   chosen wait.
4. Compare a local runtime and a deployed container. Pin compatibility date and
   client. A matching compatibility date cannot identify the deployed binary,
   proxy or route.

The local TigrisFS control sent the 4 MiB body after 10005/10005/10006 ms
without the interim response and 14/13/21 ms with it. Median final-key
confirmation dropped from 12079 to 1129 ms. At 256 KiB Expect was absent. A
single transient HTTP 500 recovered on retry.

## A handler consuming the body

Local Docker with workerd v1.20261213.1 versus deployed Cloudflare Containers.
Times in ms. The last three columns measure final success using different waits.

| Environment | 100 responses | Time to 100 | No Expect | 1.5 s limit | 10 s limit |
| --- | ---: | ---: | ---: | ---: | ---: |
| Local HTTP | 16/16 | 1.25 | 18.80 | 15.05 | 13.60 |
| Local HTTPS | 16/16 | 0.85 | 24.15 | 21.55 | 20.30 |
| Deployed HTTP | 0/16 | — | 33.35 | 1522.60 | 10024.60 |
| Deployed HTTPS | 0/16 | — | 39.30 | 1527.35 | 10027.20 |

## Forwarding to a separate Worker

| Client and route | HTTP 100 | HTTPS 100 |
| --- | ---: | ---: |
| Deployed direct, curl 8.14.1 | 3/3 | 3/3 |
| Deployed intercepted, same curl and container | 0/3 | 0/3 |
| Local Docker intercepted, curl 8.18.0 | 3/3 | 3/3 |

Each deployed intercepted request waited about one second. Removing Expect gave
39 ms on HTTP and 14 ms on HTTPS. All six eventually returned 200 with matching
digests. A second raw HTTP/1.1 client using Node 24.22.1 in both environments
with compatibility date 2026-12-13 confirmed the difference, even with a
ten-second wait. Production version identification remains unresolved. A local
fix cannot establish deployed behavior.

## Sender-side alternative

[TigrisFS PR 80](https://github.com/tigrisdata/tigrisfs/pull/80) proposed an
opt-in switch. In an Ubuntu 24.04 WSL test, Go 1.27.5, a local S3 mock omitted
the interim response. With `--no-100-continue`, a 4 MiB PUT and all three parts
of a 12 MiB upload omitted Expect. The 4 MiB default trial took 10,122.59 ms
versus 96.53 and 84.38 ms with the switch. At 12 MiB the comparison was
10,223.43 versus 237.05 and 233.42 ms. Digests matched. The command-line tests
covered the default, explicit true and explicit false.

Check the selected build for the flag. Repeat the direct/intercepted control
before carrying a patch forward. Sending the body immediately can waste
bandwidth when a server rejects the request at the headers.

## Why the managed build is still unknown

The
[version metadata binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/version-metadata/)
identified the deployed Worker version. In a separate 2026-12-15 compatibility
test with Node compatibility, `process.versions.workerd` was undefined and the
V8 string empty. The exposed Node version did not identify the proxy.

With a fixed compatibility date the five local builds from Dec 7, 9, 10, 11 and
13 matched 0, 1, 5, 6 and 11 of eleven distinguishing features of the latest
control. The deployed Worker, Durable Object and eight receiver requests matched
all eleven while the intercepted HTTP and HTTPS checks still received zero
interim responses in three attempts per scheme. These feature probes do not
identify every component in the forwarding path. See the
[adapted probes and rerun](fixtures/).
