# Replaying Chrome network controls

These six experiments run on a local Linux amd64 machine. They measure
[proxy selection, WebRTC and Alt-Svc](../../browser-controls.md#proxy-fallback-and-udp).
Only synthetic HTTPS servers and silent UDP listeners participate. The proxy
handles a fixed set of test hosts inside the same process. It never opens an
outbound connection.

## Requirements

Use an unprivileged account, Bash, Node.js 26.15.1, OpenSSL, coreutils,
iproute2, util-linux and bubblewrap. Linux must allow nested user namespaces,
a private network namespace and a virtual Ethernet pair. Install the Chrome
shared libraries before starting.

Supply a verified local installation of Playwright 1.66.0 with the matching
`playwright-core` package beside it and the corresponding Chrome for Testing
160.0.8195.19 (Playwright revision 1259, full Linux x64 binary). Set
`playwright` to the package directory containing its `package.json`, and
`chrome` to the directory containing the `chrome` executable. The runner
does not install dependencies or open a personal browser.

## Protocol

Run from this directory with a separate destination for each replay. The
optional `smoke` mode executes one iteration per arm, 15 observations in all.

```bash
set -eu
: "${playwright:?Set playwright to the installed package directory}"
: "${chrome:?Set chrome to the Chrome for Testing directory}"
output=$(mktemp -d)
./isolated.sh "$playwright" "$chrome" pilot > "$output/pilot.jsonl"
for batch in first repeat; do
  ./isolated.sh "$playwright" "$chrome" all > "$output/$batch.jsonl"
done
wc -l "$output"/*.jsonl
```

The same-tab pilot has three observations. Each full batch has 59. To repeat
one suite, replace `all` with its name.

| Suite | Trials | Controlled change |
| --- | ---: | --- |
| `proxy` | 15 | Keep the primary up, stop its listener, or refuse CONNECT with 502. Use a fresh tab per request, then a fresh context. |
| `udp` | 6 | Compare default and disabled QUIC with a loopback STUN listener. |
| `isolated-udp` | 6 | Repeat on a private virtual link in the test namespace. |
| `rtc-guard` | 8 | Toggle the WebRTC command-line restriction in temporary contexts with QUIC off. |
| `rtc-pref` | 8 | Toggle the profile preference in disposable persistent contexts with QUIC off. Check it again after shutdown. |
| `alt-svc` | 16 | Cross direct and proxied access with default and disabled QUIC. Count datagrams and request paths independently. |

Each JSON line records one observation and its suite. For `proxy`, group
`events` by listener and count refusals separately. For STUN use `packets`,
`gathering` and the HTTPS response. For Alt-Svc retain the three negotiated
protocols, direct and proxied request counts, CONNECT count and UDP count.
[The harness](run.mjs) checks the main comparisons after emitting observations.
A failure or timeout leaves an incomplete run. Keep it separate from the
[recorded batches](../../browser-controls.md#proxy-fallback-and-udp).

## Isolation and comparison limits

The historical batches mapped the caller to root inside a private user and
network namespace and used Playwright's default Chromium launch settings.
[Playwright 1.66.0](https://www.npmjs.com/package/playwright-core/v/1.66.0)
disables the Chromium sandbox by default. The [replay wrapper](isolated.sh)
uses that temporary user mapping only to set up the private link. It restores
the caller's nonzero UID and GID in a nested namespace, drops all capabilities,
clears the environment and mounts software read-only. The browser runs with
`chromiumSandbox: true`. Keep fresh measurements distinct from the originals.

Node verifies the namespace, routes, interfaces and temporary mounts before
loading Playwright. Profiles and preferences live only in private tmpfs.
The TLS key is generated in memory for each suite, and Chrome trusts its
specific public key for this test. The listeners cannot establish a real
WebRTC call or HTTP/3 session.
