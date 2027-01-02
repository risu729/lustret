# Deployment

The [CI workflow](../.github/workflows/ci.yml) deploys the Worker from `main`
after its checks and CodeQL. On 2026-12-25 at 09:38 UTC (18:38 JST) the owner
allowed sign-ins to real sites as a test, with managed Pateat and the owner's
vault. Begin with an account of little value.

One Worker, `lustret-runtime`, does everything. It has one host for the tools
and the owner's pages behind Cloudflare Access, and one for
[links to files](research/lustret-files.md) without a login. Any other host gets
a 404. On the first one every path asks for the login, also one that does not
exist.

Another Worker of the account could bind to its Durable Objects, so they answer
only calls with a [key](../runtime/caller.mjs) that only this Worker has. Each
release makes a new one, and no other place keeps it.
The entry points for a Container ask for a random key, which only the
Container's own task knows.

Each release ends the open tasks. A push therefore deploys only if it changes
what runs. The workflow builds the Worker and takes a
[digest](../.github/scripts/contents.sh) of the result, `NETWORKS` and the
inputs of the browser image. Each release leaves its digest and its commit on
the version, as its tag and message. A push with the digest of the last release
stops there, and so does one behind a newer release. An update of a linter, for
example, or of a build tool that writes the same files, deploys nothing.

The digest does not cover the other settings, the release script, `cf` itself or
updates from Debian. A run of the workflow by hand deploys them, unless a newer
commit is already out. Otherwise they wait for the next release. Do not repeat
the run of a commit that was reverted: it can deploy that commit.

A release [keeps the browser image](../.github/scripts/kept-image.sh) of the
last one unless [what it is made of](../.github/scripts/image-inputs.sh) has
changed or Debian has updates for its packages. The tests in `guest/` are not
part of it, because [`.dockerignore`](../guest/.dockerignore) keeps them out. A
new image has to reach each location before a browser
starts quickly there, and every saved profile has to
[move into it](research/profile-updates.md). If the script cannot tell, the
release builds a new image and the log says why. It
[tests](../.github/scripts/check-image.sh) that image before it uploads it,
because Debian can have changed since the checks built theirs. They build none
at all if nothing that the test uses has changed. This test runs the image's
Chrome and relay with the libraries of the runner. Only the checks run a whole
task inside an image. A run by hand builds one if
"Build a new browser image" is ticked. Each new one stays in the account's
registry. Delete old images by hand before they fill the
[storage limit](https://developers.cloudflare.com/containers/platform/limits/),
but not until 30 days after a later release replaced them: a saved profile still
[needs its image](research/profile-updates.md).

## Order

The [release script](../.github/scripts/deploy.mjs) runs
`cf deploy --no-provision` for the Worker with its image. A resource that is
missing stops the release, so these must exist beforehand:

- the Worker, created without a version, and for now the
  [earlier one](#the-earlier-public-worker)
- the R2 bucket `lustret-files`, with a rule that deletes old files
- the Access application of the tools' host
- the entry points of Recludat and of Pateat's server for
  [managed Pateat](#managed-pateat)

The owner's infrastructure repository declares the bucket, the Access
application, the `production` environment and both public hosts. A release names
no host, and cf 1.4.0 then leaves the attached ones as they are.

`MCP_HOST` and `FILES_HOST` must equal the attached hosts. The Worker
answers 404 on any other host, and a release does not notice the difference.
After a change of a host, change the setting and run the workflow by hand.

A new version resets its Durable Objects at once
(`--durable-objects-code-update-mode immediate`). By default an active object
would keep the old code for up to five minutes, while the others have the new
one. Two versions have different keys for the objects, so they refuse each
other. Never split the traffic between two versions.

### The earlier public Worker

Until 2027-01 the Worker `lustret-mcp` had both hosts and passed each call on
through a service binding. No release changes it any more. Its last version
works until the infrastructure repository has moved both hosts to
`lustret-runtime`, because the entry point `Runtime` still answers it: it sends
an
[OIDC token](https://developers.cloudflare.com/workers/configuration/federated-credentials/oidc-tokens/)
that Cloudflare signed for it, and `Runtime` checks the Worker ID in that. To
undo the move, attach the hosts to `lustret-mcp` again. Its copy of Selkies'
page and of the tools' replies stays as it is, so change neither before the
move. Once the hosts have moved for good, remove `Runtime` together with the
setting `MCP_WORKER_ID`, whose value each release looks up, and only then
`lustret-mcp`.

[Logs](logs.md) tells where to look when a task failed.

## Settings

The `production` environment holds `CLOUDFLARE_API_TOKEN`,
`CLOUDFLARE_ACCOUNT_ID` and these settings. All are secrets, because the logs
are public and the values identify the owner's account. Every release sends the
settings again.

| Setting | Meaning |
| --- | --- |
| `MCP_HOST` | Host of the tools and the owner's pages |
| `FILES_HOST` | Host of the links to files |
| `ACCESS_ISSUER`, `ACCESS_AUDIENCE` | What the Access assertion must name |
| `OWNER_SUBJECT` | The only user |
| `NETWORKS` | More networks for `open_session`, such as `first=<ID> second=<ID>`. Can be empty. Used by the build |

The release also sends the account ID, the ID of `lustret-mcp`, which it reads
from Cloudflare, and the new key for the objects.

The token can edit both Workers, write Containers in the account and bind
Workers to any network of the account. Cloudflare has no narrower permission for
the last two. It cannot change the routes of the two hosts.

## Sites

The Worker reaches sites through its `NETWORK` binding, the account's
default Workers VPC network. `NETWORKS` adds one binding for each other
[virtual network](https://developers.cloudflare.com/workers-vpc/configuration/vpc-networks/#select-a-virtual-network)
that a task can choose. A name has lowercase letters and digits, and an agent
reads it in `list_profiles`. After a change of the setting run the workflow by
hand. If a network is removed, the profiles that use it cannot open until a task
chooses another one for them.

A version from before 2026-12-29 does not know these choices and opens such a
profile through the default network, which can end its logins. It also needs the
secret `BLOCKED_HOSTS`, the owner's hosts that Chrome may not open, or its
release stops. Set that again before such a rollback.

Every deployment with such a binding needs
[Connectivity Directory Admin](https://developers.cloudflare.com/workers-vpc/configuration/vpc-networks/).
On 2026-12-25 at 03:17 UTC (12:17 JST) the owner chose to give the token this
permission from now on.

These networks also lead to the owner's private hosts and devices. Lustret does
not check destinations. **Only a network policy in Cloudflare Gateway keeps
sites away from private addresses.** The owner's infrastructure repository
declares it, for every virtual network. Before a change to that policy, to a
binding or to the account's private routes, read
[what it has to cover](research/lustret-files.md#refusing-private-destinations),
and repeat the test there afterwards. If a private address is reachable, remove
the bindings, deploy and tell the owner.

## Managed Pateat

`mise run build` downloads the [pinned release](../managed/README.md) and
verifies it. The Worker carries the package as an asset and the receipt as a
setting, and installs both in each new Container. Every request goes through
the Worker first, and it serves only the files of the owner's pages.

| Binding | Reaches | Purpose |
| --- | --- | --- |
| `VAULT` | `Browser` of `recludat` | The logins of the owner's vault |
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
never one before 0.11.3: it refuses a catalog page of more than 64 items, which
Recludat sends since
[recludat#144](https://github.com/risu729/recludat/pull/144), so Pateat finds no
account on any site. One before 0.17.0 refuses the name of Bitwarden's cloud
that Recludat sends now, and fills nothing either.
