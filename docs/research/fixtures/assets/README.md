# Managed extension asset trial

This Linux trial loads the checkout's installer coordinator and guest launch
helpers in Miniflare. Local workerd serves synthetic binary files through a
real ASSETS binding. The container is a test double with a WritableStream.
It validates the argument vector, user, group, working directory, signal and
standard streams. It never launches setpriv, a role, Chrome or a container.

## Run locally

Use a non-root shell on Linux x64 with Bash, Bubblewrap, timeout, sed,
user and network namespaces, and the repository's preinstalled mise tools.
The read-only mounts require `/etc/ld.so.cache` and
`/usr/share/ca-certificates/mozilla/ISRG_Root_X1.crt`.
Supply an existing node_modules directory with Miniflare 5.20261216.0 and
workerd 1.20261217.1. Its dependencies and native binaries must resolve from
within that directory when mounted read-only. Run from the repository root
with an absolute path to that directory.

```sh
MISE_OFFLINE=1 MISE_AUTO_INSTALL=0 mise exec -- bash \
  docs/research/fixtures/assets/run.sh /path/to/node_modules
```

The launcher clears the environment, creates a loopback-only namespace,
and checks for external routes. The Worker rejects outbound traffic.
Inputs are read-only and the synthetic files and Worker storage live in
temporary memory. A run needs no account, live service or extension package.
Keep any captured results outside the repository.

A successful run exits zero and prints JSON lines ending with 41 checks,
15 denied direct asset requests and zero outbound attempts. A nonzero exit
or a missing final summary means the trial did not complete. The output
includes source digests, runtime versions, effective compatibility flags
and counts. The stream chunk count can depend on the runtime.

## Coverage

The first profile uses Miniflare's own workerd with compatibility date
2026-12-15. The second uses the supplied top-level workerd with date
2026-12-17. Both use the default compatibility flags. The fixture sets
Worker-first routing and explicitly denies direct asset requests.

The checks cover exact transfer, a cache hit, a missing asset, invalid lengths,
digest mismatch, aborted leases and guest refusal. The supervisor and package
installer have different identities. The latter must stop when the simulated
role returns 2 or setpriv returns 127 during either the check or install step.
The last case streams the full 25 MiB limit.

These results cover local binding behavior and the calls requested by the
coordinator. They cannot establish kernel privileges, real process behavior,
release provenance, hosted routing, upload limits or browser activation.
