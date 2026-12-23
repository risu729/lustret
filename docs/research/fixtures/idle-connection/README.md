# Browser connection while a Durable Object is idle

Run the [browser controller](../../../../runtime/browser-run.mjs) in local
Durable Objects without any client for 205 seconds. The documented eviction
window is 70 to 140 idle seconds. Objects with an alarm still get one event
every minute. The guest is synthetic. No Chrome, Container or
Cloudflare account is involved.

Install the pinned packages in an empty scratch directory outside the
checkout. Then run the probe from the repository root. It listens on
loopback only and takes about three and a half minutes.

```sh
npm install --prefix /path/to/scratch \
  miniflare@5.20261216.0 workerd@1.20261217.1
mise exec -- node docs/research/fixtures/idle-connection/probe.mjs \
  /path/to/scratch/node_modules
```

The [probe](probe.mjs) starts one object of each kind, sends one request
after 205 seconds and prints one line per kind.

- `none` holds nothing. `pending` passes one endless promise to
  `waitUntil`. `alarm` only sets an alarm every minute. These controls have
  no browser, so `confirmed` stays false.
- `memory` runs the controller with a guest in the same isolate. Its
  object sets the alarm and calls `hold` from it.
- `loopback` does the same with one HTTP exchange to a server in the probe.
  The request body is stdin and the response body is stdout.

`sameInstance` reports whether the object kept its memory. `row` checks
that its SQLite row is still there. The probe fails if the controller loses
its connection or cannot confirm an exit. See the
[result and limits](../../persistence.md#keeping-the-connection-while-idle).
