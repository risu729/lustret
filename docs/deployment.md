# Deployment

The [CI workflow](../.github/workflows/ci.yml) deploys both Workers from `main`
after its checks and CodeQL. The first deployment is a trial with synthetic
data. Do not sign in to a real site with it.

| Worker | Reached through |
| --- | --- |
| `lustret-mcp` | One host for the tools behind Cloudflare Access, and one for [links to files](research/lustret-files.md) without a login |
| `lustret-runtime` | Only the service binding of `lustret-mcp` |

A push deploys only if the image, a Worker or a tool version differs from the
last complete release. A release is complete when both Workers name the same
commit and both hosts answer. A run of the workflow by hand deploys again, for
example after a setting changed, unless a newer commit is already out. Each
release stores another browser image in the account's registry and ends the open
tasks. Delete old images by hand before they fill the
[storage limit](https://developers.cloudflare.com/containers/platform/limits/),
but not until 30 days after a later release replaced them: a saved profile still
[needs its image](research/profile-updates.md).

## Order

The [release script](../.github/scripts/deploy.mjs) runs
`cf deploy --no-provision` for the private Worker with its image, then for the
public one with its hosts. The private Worker must exist first, because the
public one calls it. A resource that is missing stops the release, so these
must exist beforehand:

- both Workers, created without a version
- the R2 bucket `lustret-files`, with a rule that deletes old files
- the Access application of the tools' host

The owner's infrastructure repository declares the last two and the `production`
environment.

Check both host names before the first release. In CI, cf takes a host over from
another DNS record or Worker without asking.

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

The token can edit these two Workers, write Containers in the account and change
routes in the zone of the two hosts. Cloudflare has no narrower permission for
the last two.

## Without sites

The private Worker has no `NETWORK` binding yet, so its relay answers every
connection to a site with 502. Chrome, profiles, scripts on blank pages and
files work. The binding needs
[Connectivity Directory Admin](https://developers.cloudflare.com/workers-vpc/configuration/vpc-networks/),
which could also reach the owner's private network. Before adding it:

1. Get the owner's approval for the permission.
2. Add `NETWORK: bindings.vpcNetwork({ networkId: "cf1:network" })` to the
   [configuration](../runtime/cloudflare.config.ts), and take the binding from
   it in the [whole-task test](../runtime/built.mjs).
3. Run every step of the
   [test plan](research/lustret-files.md#refusing-private-destinations) with
   synthetic names before a real site is opened.
