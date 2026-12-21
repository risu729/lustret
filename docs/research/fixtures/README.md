# Browser runtime experiments

These fixtures accompany the runtime tests recorded on 2026-12-15 JST. The
original environments varied by test. The local checks below ran on 2026-12-20
JST. They do not require a Cloudflare account.

## Which side is waiting for the upload?

When a client sends `Expect: 100-continue`, it may wait for an interim response
before writing the body. Capture the sequence of responses and the reason the
client started sending. A successful final status alone hides a wait for a
client timeout.

Run `node test.mjs` from this directory with Node.js and curl on PATH. The
[local harness](test.mjs) binds an ephemeral IPv4 loopback port. The
[guest probes](probes.mjs) run as child processes. They record status lines,
time to send, whether the body was sent after an interim response or a timeout,
and whether the returned digest matches the sent bytes. The direct tests use 4
MiB of fixed bytes. The forwarded tests also use a five-byte text control.

With Node.js 26.15.1 on Windows x64 the following checks passed.

| Control | Expected observation |
| --- | --- |
| No Expect header | Send the body immediately. |
| Interim 100 | Send the body after the interim status, then verify the digest. |
| Early final 403 | Close without sending the body. |
| No interim response, large upload | The client eventually sends on timeout and the body still matches. |
| curl over HTTP/1.1 | Compare the plain request with three requests using Expect. All four bodies match. |
| Runtime features | The local receiver returns the same twelve feature results as the local sender. |

The simulator uses Node as the receiver and HTTP on loopback. This verifies the
measurement logic. It cannot establish how workerd, a live proxy or a managed
container handles interim statuses.

## Worker and container probes

| Source | What to compare |
| --- | --- |
| [features.mjs](features.mjs) | With `nodejs_compat`, check diagnostics channels, stream consumers, V8 string representation, disposable temporary directories, file URL buffers, UUID v7, module lookup, cipher options, weak collection and Promise identity, digest aliases and USV conversion. Keep the exception names. |
| [direct-worker.mjs](direct-worker.mjs) | The intercepted request ends in a Worker. Compare the body reader with a receiver that sends 403 immediately. |
| [fingerprint-worker.mjs](fingerprint-worker.mjs) | Read the feature results in the entry Worker, Durable Object and receiver. Compare values per context with the same compatibility date. |
| [forward-worker.mjs](forward-worker.mjs) and [origin.mjs](origin.mjs) | The receiver forwards to a controlled origin. Compare HTTP and HTTPS interception, curl and raw sockets, and the Expect header observed at the origin. |

To reproduce in an isolated harness, bind `LAB` to the selected module's `Lab`
Durable Object with a disposable Node container. Supply `DATE` and a temporary
`KEY` in the harness. Send authenticated POSTs to `/version`, `/run` and `/tls`.
The long variants `/long` and `/tlslong` use a ten-second waiting window. The
forwarding test adds `/big`, `/tlsbig`, `/curl` and `/tlscurl`. Use `/stop` to
destroy only that test instance. The original forwarding trial used
compatibility date 2026-12-13. The feature comparison held 2026-12-07 and
`nodejs_compat` constant across builds.

The forwarding version here uses an `ORIGIN` service binding and the fixed
non-secret `PROBE` marker `synthetic-only`. No public origin or runtime package
installer is included. Provide curl in the test image. A direct socket-to-origin
control lives in the local harness. Use a test trust root for TLS. Keep external
internet access disabled. These adaptations do not reproduce a direct internet
request from a managed guest, nor the original origin's routing and caching.

## S3 client control

The [patch](tigrisfs/no-100-continue.patch) adds the opt-in `--no-100-continue`
flag to
[tigrisfs v1.2.7](https://github.com/tigrisdata/tigrisfs/tree/ce75b69142660935855fc01e14db16c5acb002a5).
It forwards a single setting to the AWS SDK. Its test covers the original
default, the flag alone and explicit false. The option exists only in the
experimental build here.

Use a scratch directory on Linux amd64 with Go, patch, Python 3, FUSE3 and
permission to mount a user filesystem. Download
[the exact source archive](https://codeload.github.com/tigrisdata/tigrisfs/tar.gz/ce75b69142660935855fc01e14db16c5acb002a5),
extract it separately and copy build.sh, trial.py and no-100-continue.patch from
[tigrisfs](tigrisfs/) into an empty scratch directory. The
[build script](tigrisfs/build.sh) copies the source again before patching. The
build may fetch Go dependencies.

```sh
sh build.sh /path/to/pristine-tigrisfs-source
python3 trial.py original:4 default:4 patched:4 default:12 patched:12
```

The [trial](tigrisfs/trial.py) starts a local S3 stand-in that withholds the
interim response. It uses synthetic credentials, mounts the test filesystem on a
new directory, writes a fixed payload, flushes it, waits for fsync, compares the
reassembled body by digest and unmounts after each trial. `original` selects the
unmodified binary. `default` and `patched` use the new binary with the option
off and on. Keep the local diagnostic files in the scratch directory.

On Ubuntu under WSL, Go 1.27.5, Python 3.14.4 and FUSE3, the configuration tests
and all five digest comparisons passed. One run per condition gave the following
wall times.

| Payload | Original | New binary, default | New binary, flag enabled |
| --- | ---: | ---: | ---: |
| 4 MiB | 10,127 ms | 10,070 ms | 90 ms |
| 12 MiB | Untested | 10,226 ms | 232 ms |

Both default paths sent the header. With the flag, it was absent on the single
upload and on all three multipart requests. This isolates the client wait under
a deliberately silent local server. The numbers do not predict object-store
throughput or justify a production change.

## Additional tests

The [early controls](early-controls.mjs),
[browser controls](browser-controls/verify.mjs) and
[delivery controls](delivery-controls.mjs) check stored results. Run from this
directory with Node 26.15.1.

```sh
node --test early-controls.mjs delivery-controls.mjs browser-controls/verify.mjs
node test.mjs
```

The HTTP client experiment runs only against a local receiver.
Run [Chrome](delivery/) and [Renovate](renovate/) trials separately in
disposable environments. Keep test keys and synthetic profiles out of the
checkout.

### S3 client wire test for v1.2.8

Copy [the Go control](tigrisfs/lustret_test.go) into a scratch directory
and run the following there. The digest fixes the exact reviewed diff.
If it changes, stop and inspect the upstream patch. Use Go 1.27.5, Git,
the GitHub CLI, Linux user and network namespaces and iproute2. The second
test uses anonymous synthetic requests on loopback without a real bucket.

```sh
set -eu
git clone --depth 1 --branch v1.2.8 https://github.com/tigrisdata/tigrisfs.git upstream
gh api -H 'Accept: application/vnd.github.diff' repos/tigrisdata/tigrisfs/pulls/80 > expected.diff
echo '9994d4d2883292cb259204ca04d4efeaf9f38e57f525affac89b7f08d1cd0cc0  expected.diff' | sha256sum -c -
cd upstream
test "$(git rev-parse HEAD)" = e1104591057ed62e449963a6df55b02a2bf8d384
git apply --check ../expected.diff
git apply ../expected.diff
cp ../lustret_test.go core/cfg/
go test -mod=readonly -run '^TestS3No100Continue$' -count=1 ./core/cfg
GOPROXY=off AWS_EC2_METADATA_DISABLED=true unshare -Urn sh -ec 'ip link set lo up; go test -mod=readonly -run "^(TestLocalContinueBehavior|TestS3No100Continue)$" -count=1 -timeout=60s -v ./core/cfg'
```

See [the results](../delivery-controls.md#tigrisfs-update). The patch includes
context from TigrisFS. Retain the [Apache 2.0 license](tigrisfs/LICENSE) and
[GeeseFS notices](tigrisfs/LICENSE.geesefs) with that material.
