# Deployment

The [CI workflow](../.github/workflows/ci.yml) deploys both Workers from `main`
after its checks and CodeQL. On 2026-12-25 at 09:38 UTC (18:38 JST) the owner
allowed sign-ins to real sites as a test, with managed Pateat and the owner's
vault. Begin with an account of little value.

| Worker | Reached through |
| --- | --- |
| `lustret-mcp` | One host for the tools behind Cloudflare Access, and one for [links to files](research/lustret-files.md) without a login |
| `lustret-runtime` | Only `lustret-mcp`, through a service binding |

With each call `lustret-mcp` sends an
[OIDC token](https://developers.cloudflare.com/workers/configuration/federated-credentials/oidc-tokens/)
that Cloudflare signed for it. `lustret-runtime` [checks](../runtime/caller.mjs)
the Worker ID in it. Its Durable Objects answer only itself, by the same check.
The entry points for a Container ask for a random key, which only the
Container's own task knows.

A push deploys only if the image, a Worker or a tool version differs from the
last complete release. A release is complete when both Workers name the same
commit. A run of the workflow by hand deploys again, for
example after a setting changed, unless a newer commit is already out. Each
release ends the open tasks.

A release [keeps the browser image](../.github/scripts/kept-image.sh) of the
last one unless `guest/` has changed or Debian has updates for its packages. A
new image has to reach each location before a browser starts quickly there, and
every saved profile has to [move into it](research/profile-updates.md). If the
script cannot tell, the release builds a new image and the log says why. A run
by hand builds one if "Build a new browser image" is ticked. Each new one stays
in the account's registry. Delete old images by hand before they fill the
[storage limit](https://developers.cloudflare.com/containers/platform/limits/),
but not until 30 days after a later release replaced them: a saved profile still
[needs its image](research/profile-updates.md).

## Order

The [release script](../.github/scripts/deploy.mjs) runs
`cf deploy --no-provision` for the private Worker with its image, then for the
public one. The private Worker must exist first, because the
public one calls it. A resource that is missing stops the release, so these
must exist beforehand:

- both Workers, created without a version
- the R2 bucket `lustret-files`, with a rule that deletes old files
- the Access application of the tools' host
- the entry points of Recludat and of Pateat's server for
  [managed Pateat](#managed-pateat)

The owner's infrastructure repository declares the bucket, the Access
application, the `production` environment and both public hosts. A release names
no host, and cf 1.4.0 then leaves the attached ones as they are.

`MCP_HOST` and `FILES_HOST` must equal the attached hosts. The public Worker
answers 404 on any other host, and a release does not notice the difference.
After a change of a host, change the setting and run the workflow by hand.

A new version of the private Worker resets its Durable Objects at once
(`--durable-objects-code-update-mode immediate`). By default an active object
would keep the old code for up to five minutes, while the others have the new
one.

[Logs](logs.md) tells where to look when a task failed.

## Settings

The `production` environment holds `CLOUDFLARE_API_TOKEN`,
`CLOUDFLARE_ACCOUNT_ID` and these settings. All are secrets, because the logs
are public and the values identify the owner's account. Every release sends the
settings again.

| Setting | Meaning | Worker |
| --- | --- | --- |
| `MCP_HOST` | Host of the tools | public |
| `FILES_HOST` | Host of the links to files | both |
| `ACCESS_ISSUER`, `ACCESS_AUDIENCE` | What the Access assertion must name | public |
| `OWNER_SUBJECT` | The only user | public |
| `BLOCKED_HOSTS` | The owner's hosts, which Chrome may not open | private |
| `NETWORKS` | More virtual networks, such as `first=<ID> second=<ID>`. Can be empty | private, at build time |
| `PROBE_TARGETS` | Temporary, for the [Gateway probe](../runtime/gateway-probe.mjs) | private |

The release also sends the account ID to the private Worker, with the IDs of
both Workers, which it reads from Cloudflare. A Worker that is deleted and
created again gets a new ID, so run the workflow by hand after that.

The token can edit these two Workers, write Containers in the account, bind
Workers to any network of the account and change routes in the zone of the two
hosts. Cloudflare has no narrower permission for the last three.

## Sites

The private Worker reaches sites through its `NETWORK` binding, the account's
default Workers VPC network. Every deployment with the binding needs
[Connectivity Directory Admin](https://developers.cloudflare.com/workers-vpc/configuration/vpc-networks/).
On 2026-12-25 at 03:17 UTC (12:17 JST) the owner chose to give the token this
permission from now on, and to remove it if the test below failed. It
[passed](research/lustret-files.md#refusing-private-destinations) the same day.

The same network leads to the owner's private hosts and devices. The relay
refuses them. After a change to that check, to the binding or to the account's
private ranges, repeat the
[test](research/lustret-files.md#refusing-private-destinations) with synthetic
names. If a private host is reachable, remove the binding, deploy,
have the permission removed and tell the owner.

## Managed Pateat

`mise run build` downloads the [pinned release](../managed/README.md) and
verifies it. The private Worker carries the package as its only asset and the
receipt as a setting, and installs both in each new Container. It has no public
address, so the asset has none either.

| Binding | Reaches | Purpose |
| --- | --- | --- |
| `VAULT` | `Browser` of `recludat-vault` | The logins of the owner's vault |
| `SERVICE` | `ManagedBrowser` of `pateat-api` | Settings, recipes and codes |

With each call the Worker sends a token of its own (`VAULT_TOKEN`,
`SERVICE_TOKEN`). Both sides compare the Worker ID in it with their setting
`LUSTRET_WORKER_ID`, which the owner's infrastructure repository declares.
Change it there if `lustret-runtime` is ever created again. If either side
refuses, Chrome still starts and Pateat fills nothing.
[This page](research/lustret-pateat.md#startup-and-subsequent-reads) describes
how a request from Chrome gets there.

To go back to a browser without Pateat, revert the commit that added these
bindings. An older release of Pateat needs only its line in `pateat.lock`, but
never one before 0.4.0: it refuses the whole catalog that `recludat-vault` sends
since [recludat#114](https://github.com/risu729/recludat/pull/114), so Pateat
finds no account on any site.
