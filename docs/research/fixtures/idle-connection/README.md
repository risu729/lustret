# Browser connection while a Durable Object is idle

Run the [browser controller](../../../../runtime/browser-run.mjs) in local
Durable Objects and leave them idle. The trial compares passing the run to
`waitUntil` with not doing so. The guest is synthetic. No Chrome, Container
or Cloudflare account is involved.

Install the pinned packages in an empty scratch directory outside the
checkout. Then run the probe from the repository root. It listens on
loopback only and takes about one minute.

```sh
npm install --prefix /path/to/scratch \
  miniflare@5.20261216.0 workerd@1.20261217.1
mise exec -- node docs/research/fixtures/idle-connection/probe.mjs \
  /path/to/scratch/node_modules
```

The [probe](probe.mjs) starts eight objects and prints one line for each
guest and mode. The [Worker](worker.mjs) offers two guests.

- `memory` keeps the guest in the same isolate. Nothing but `waitUntil`
  can keep the object in memory.
- `loopback` makes one HTTP exchange with a server in the probe. The
  request body is stdin and the response body is stdout.

`sameInstance` reports whether the object kept its memory. `row` checks
that its SQLite row is still there. The probe fails if a run passed to
`waitUntil` loses its connection. It also fails if an exit is confirmed
without a connection. See the
[result and limits](../../persistence.md#keeping-the-connection-while-idle).
