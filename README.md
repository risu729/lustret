# Lustret

Lustret is a browser service for Model Context Protocol clients. It will
start Chrome on demand, reuse named browser profiles and support sign-in
through [Pateat](https://github.com/risu729/pateat).

The [Linux browser image](guest/) packages Chrome Stable and the matching
browse extension and relay. Tests run against isolated synthetic profiles.
An [offline verifier](managed/) checks a proposed managed Pateat release.
Before Chrome starts, the [launch helper](runtime/managed-package.mjs)
checks the local copy and streams a missing or changed package to the
[guest installer](guest/README.md#installing-managed-pateat).
The [task coordinator](runtime/temporary-task.mjs)
binds each browser operation to one temporary profile. It permits the
same task to resume after an idle stop for 24 hours from the last use.
The [browser controller](runtime/browser-run.mjs) holds the private
connection to Chrome and saves only after it confirms a clean exit.
One [list](runtime/browsers.mjs) limits the browsers that run at once and
lends a named profile to one task from startup to confirmed shutdown. A later
task can reuse its snapshot.
The [public Worker](mcp/) checks the owner's Access assertion and offers the
browser tools over MCP. The [private Worker](runtime/worker.mjs) runs each task
in a Durable Object of its own. Its Containers reach sites only through
that Worker.
These components have local tests. CI also builds both Workers and validates
their uploads. On `main` it [deploys them](docs/deployment.md) together with
[managed Pateat](docs/deployment.md#managed-pateat), which signs in with the
owner's vault.

The [design review](docs/research/lustret.md) distinguishes initial targets
from proposals. See the [measurements and reproduction code](docs/research/)
for the underlying trials. [Choosing a profile](docs/profiles.md) says when a
task should keep its logins.

## Development

Install [mise](https://mise.jdx.dev/), Git, curl and Python 3.11 or newer
at `/usr/bin/python3` on Linux.
Review the [tool configuration](mise.toml) before trusting it.

```sh
mise trust
mise install --locked
mise run fix
mise run ci
```

The local install sets up [hk](hk.pkl) for staged files. `mise run fix`
applies formatters and automatic fixes. `mise run ci` checks the tracked
files and runs the offline tests, including the loopback fixtures. The
[CI workflow](.github/workflows/ci.yml) also builds and checks the
[browser image](guest/) when the image, a Worker or a tool version changes. It
then builds the private Worker with that image and runs one task through both
Workers and Chrome. `mise run check:runtime` does that last part locally with
Docker on Linux.

## Licensing

Original work is available under the [MIT License](LICENSE). A patch for
TigrisFS from an earlier trial includes
[third-party code and notices](docs/research/fixtures/tigrisfs/).
Browser binaries and extension packages are not distributed here.
