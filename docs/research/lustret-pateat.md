# Managed browser login and release boundaries

December 21, 2026 JST. This review compares the Pateat and Recludat source
trees with the proposed [Lustret runtime](lustret.md). No live vault or
signed managed release was used.

## Components at the measured revisions

| Repository | Verified behavior in the pinned source | Missing for a managed browser |
| --- | --- | --- |
| [Pateat](https://github.com/risu729/pateat/blob/5e4411fe3c292f4f15e23b2a496dd28daac04b8a/docs/adr/0093-recludat-managed-vault.md) | A [single-connection adapter](https://github.com/risu729/pateat/blob/5e4411fe3c292f4f15e23b2a496dd28daac04b8a/apps/extension/src/vault/recludat.ts#L123-L202) accepts an injected client. The ordinary extension still uses its local connection. | A managed build, host integration, trusted context and settings, aggregation across enabled connections and the real transport. |
| [Recludat](https://github.com/risu729/recludat/blob/3437ed91e35f8d35548443c55e89f31d9cfb500c/workers/vault/index.mjs#L60-L103) | The managed exchange uses a test-supplied control binding. The [production config](https://github.com/risu729/recludat/blob/3437ed91e35f8d35548443c55e89f31d9cfb500c/workers/vault/cloudflare.config.ts) does not supply that binding. The separate [management read](https://github.com/risu729/recludat/blob/3437ed91e35f8d35548443c55e89f31d9cfb500c/workers/vault/account.mjs#L77-L117) can refresh a connected account. | Connect the Pateat entrypoint to the protected account, refresh and revocation checks. Keep its caller and operations distinct from the management interface. |
| Lustret | The [runtime](runtime.md), [profile](persistence.md) and [file](files.md) studies used synthetic data. | Verify the signed extensions, constrain the guest, establish a new run and allow only the expected extension to use the private transport. |

Pateat owns account selection and filling. Recludat owns the connection
and performs operations on secret material. Lustret should expose browser
operations to callers. It needs neither the management MCP tools nor an
owner enrollment flow.

## Package and integration trials

The [Pateat package migration](https://github.com/risu729/pateat/pull/2175) pins
both
[Recludat packages](https://github.com/risu729/recludat/tree/v1.0.1#npm-packages)
to 1.0.1. The ordinary extension uses the provider locally. The managed adapter
uses the client and its standalone WASM with an injected transport. Pateat still
matches URLs and selects accounts. Neither npm package provides the
authenticated connection between a running browser and the vault.

The [catalog session](https://github.com/risu729/pateat/pull/2185) can
reuse a verified catalog in memory for one connection. It checks the
revision before reuse and rechecks the selected operation. Integration
still needs to account for every enabled connection before relying on a
sole match, a default or an empty result.

## Startup and subsequent reads

The owner decided on 2026-12-23 not to use Native Messaging. Managed Pateat
sends its requests to the Lustret Worker itself, and the Worker decides whether
to answer. No grant enters the guest, so the extension has nothing to redeem or
keep.

The [vault entrypoint](../../runtime/vault.ts) implements this path. Before
each start of Chrome, also after a restore, the task's Durable Object installs
the pinned release, asks Recludat for the connected account and gives the launch
a random ID. If Recludat has no account or takes over five seconds, Chrome
starts anyway and Pateat gets no answer. The object then
[intercepts one private hostname](https://developers.cloudflare.com/containers/configuration/workers-connections/)
of the Container, with the task and the launch in the `props`. A request looks
like this:

```text
POST http://pateat.invalid/vault           written by the guest
Origin: chrome-extension://<32 letters>    written by the guest
props: { task, launch }                    attached by the Durable Object
```

An answer needs all of these:

- `launch` is the task's current one. A new start, a stop and the loss of the
  Durable Object's memory end it. The check runs again before the reply.
- `Origin` is exactly the ID of the pinned release. A missing origin, a site's
  origin and an old release's ID get no answer.
- The method and the whole URL are the fixed ones, and the body has a declared
  size of at most 1 MiB.

Any other request for the vault, a refusal by Recludat and a failure all end
with an empty 403. Pateat's
[document](https://github.com/risu729/pateat/blob/main/docs/architecture.md#managed-catalog-sessions)
lists the bodies. The object answers `session` itself with the account of the
launch and its `server`, which is `cloud-us`, `cloud-eu` or the origin of a
Vaultwarden server. It also answers the questions about
[the agent's choice](#choosing-an-account). It passes the others to Recludat
with the account of the launch, so that the guest cannot name another one.

An earlier version of this proposal used HTTPS. Chrome sends every request to
the [guest's proxy](../../guest/supervisor/src/network.rs), which would then
need a certificate that Chrome trusts. With plain HTTP the request goes from
Chrome to that proxy inside the Container and from there to the Durable Object's
interception, as the [site relay](lustret-files.md#the-site-relay) does.

On 2026-12-23 at 21:21 UTC the owner chose that Pateat does the same here as in
ordinary Chrome. It reads and writes settings and recipes, fills codes sent by
mail and SMS and may have a new site analysed. The owner knew that whoever takes
over Lustret then gets passwords and codes. These requests go to the same host,
and the
[service entrypoint](../../runtime/service.ts) passes them on:

```text
POST http://pateat.invalid/v1/settings     written by the guest
Origin: chrome-extension://<32 letters>    written by the guest
Pateat-Method: GET                         written by the guest
props: { task, launch }                    attached by the Durable Object
```

The origin is checked as for the vault. The launch is checked once, before the
request goes on. These requests also work without a usable vault. The extension
always sends a POST and names the real method, because Chrome leaves the origin
out of a GET. A page on this host could otherwise send the same GET as the
extension.

Lustret calls the `ManagedBrowser` entrypoint of `pateat-api`
([API](https://github.com/risu729/pateat/blob/main/services/api/README.md#managedbrowser))
over a Service Binding, whose props must be
`{ consumer: "lustret-runtime", scope: "device-v1" }`. The service gets the real
method, the URL, the content type and the body. The only other header is
`Authorization` with the OIDC token of `lustret-runtime`, which the guest never
sees. It limits the sizes, and its answers reach the extension unchanged.
A failure ends with an empty 503.

**An origin does not authenticate a process.** Another program in the container,
or an extension that can rewrite request headers, can send the same one. The
owner accepted this for a fixed guest image with a fixed set of extensions.
Revisit it before adding a strongly privileged extension or letting arbitrary
programs run in the guest.

The browse extension is part of that fixed set and holds `debugger` and
`webRequest`. The [local run](lustret.md#building-the-worker) therefore checks
this in the built image with browse 0.5.1 and a small synthetic extension in
place of Pateat. The extension got its answers. These got none:

- an `execute` script with its own `fetch`, which browse refuses.
- a blank page that names the extension's origin in a header, which Chrome
  ignores. For the service Chrome first asks with a preflight, gets a 403 and
  sends nothing more. The unit tests refuse a site's origin.

The [release check](../../managed/README.md) refuses an extension whose files a
page could open, so none of its frames can appear in a page.

In a separate trial on 2026-12-23, `execute` offered no Node module, CDP session
or request API either. It refused to change headers, to intercept requests and
to open the extension's address in a tab. Repeat that trial for each update of
browse.

The [deployment](../deployment.md#managed-pateat) contains the pinned release
and the bindings to both. On a real Container, confirm that the private name is
intercepted and that an old launch gets no answer. Test concurrent requests,
lost replies, extension service worker restarts, revoked builds and snapshot
recovery with the real extension.

An accepted launch says nothing about current vault contents. Exercise an edit
from a second client while the browser stays open. The next selection must
observe the edit. Recheck the connection, generation, policy, attempt,
destination, tab, frame and top-level document before releasing a result. Test
[remaining browser integration cases](https://github.com/risu729/pateat/blob/5e4411fe3c292f4f15e23b2a496dd28daac04b8a/docs/architecture.md#L581-L584),
including changed submission origins and related-origin passkeys. Test edits
between discovery and use, loss of sync, pause, lock, logout, key changes and
revocation. Reject stale choices even after an observed A → B → A transition.
Recheck every enabled connection when selecting a login and before releasing a
result. Refresh a changed catalog and repeat selection. A key change or a failed
refresh stops automatic use. Keep this check independent of startup and of the
separate management MCP server.

Fetch settings and recipes independently of vault data. All browsers of the
owner use one device of Pateat's service. A named browser profile does not
choose the settings identity. Keep exclusions, defaults,
quarantine, manual locks, pauses and policy changes effective during a run.
Avoid copying interactive device credentials or Access cookies. If any
required connection or policy is missing, stop automatic fill. Never
silently select another account.

## How much data does selection need?

Authorization for the connected vault and the amount transferred on one lookup
are independent decisions. The
[client in the original trial](https://github.com/risu729/recludat/blob/3437ed91e35f8d35548443c55e89f31d9cfb500c/client/connection.mjs#L40-L74)
collects every metadata page for a connection. Pateat checks a catalog during
selection and checks again before use. Secret results are requested
individually. The
[provider](https://github.com/risu729/recludat/blob/3437ed91e35f8d35548443c55e89f31d9cfb500c/workers/provider.mjs#L68-L69)
selects up to 64 items. The
[exchange](https://github.com/risu729/recludat/blob/3437ed91e35f8d35548443c55e89f31d9cfb500c/workers/vault/operations.mjs#L35-L107)
limits the sum of encoded item metadata to 1 MiB per page and replies to 2 MiB
in UTF-8. Its
[parser](https://github.com/risu729/recludat/blob/3437ed91e35f8d35548443c55e89f31d9cfb500c/workers/wire.mjs#L27-L30)
checks 8,192 UTF-16 code units for the request and 131,072 for the separate
assertion input. The
[Rust client](https://github.com/risu729/recludat/blob/3437ed91e35f8d35548443c55e89f31d9cfb500c/crates/credential-client/src/lib.rs#L235-L241)
also checks an 8,192-byte request limit when correlating a reply. Enforce
transport byte limits independently. Advance by actual page length. Require a
single key and data generation, no omissions or duplicates and a complete
response for every relevant connection. In a mixed vault, the
[provider in that trial](https://github.com/risu729/recludat/blob/3437ed91e35f8d35548443c55e89f31d9cfb500c/workers/provider.mjs#L38-L56)
can report unsupported records to management while refusing an incomplete Pateat
catalog.

In one
[hosted synthetic trial](https://github.com/risu729/recludat/blob/3437ed91e35f8d35548443c55e89f31d9cfb500c/docs/research/cloudflare.md#L46-L60),
1,024 items took 16 pages and 549 ms, followed by 29 ms for the last field. This
excludes the complete managed extension flow. At 10,000 items, two full scans
with 64 items per page plus one lookup require 315 internal exchanges. That
calculation does not prescribe 315 provider syncs. Smaller pages, more
connections and re-selection can increase that number.

On first use, verify all the metadata of each enabled connection in one
consistent generation. Split the output into bounded pages. Avoid repeating a
provider sync or full verification for each page. Reuse the complete catalog
only in the trusted extension's memory for this run. Discard it on shutdown
and refetch it on memory loss. A freshness check still covers every enabled
connection when a search has no matches, a sole match or a default. Reuse
requires the same connection and key, data and authorization generations.
Reject different contents under an unchanged generation. A matching receipt
alone cannot authorize use. Fetch fields, live codes and assertions separately.

Pateat applies its existing matching and selection rules. A server-side URL
search could discard the information needed to establish uniqueness. Exercise
equivalent domains, URI modes, duplicates across connections, exclusions,
manual choices, linked and additional fields, stale documents, an RP ID
without a matching login URI, conditional WebAuthn and expiring codes.
Compare candidate sets, ordering, selected accounts and refusals. Measure
bytes, round trips, peak memory and end-to-end latency. The
[local observations](delivery-controls.md#catalog-cost) separate provider
work from transport costs.

Use Pateat's configured default when its existing rules resolve a unique
choice. If multiple candidates remain or policy requires a person to
choose every time, stop and report that a choice is needed.
[The agent can then choose](#choosing-an-account). A valid selection cannot turn
permission to fill into permission to submit.

Return only the needed value, current eligible code or bound assertion through
the private path. Verify RP ID, challenge, credential selection, origin, counter
and policy. By default, a selected passkey can sign without a second
confirmation or re-entry of the master password. Respect stricter user settings.
UP and UV flags cannot certify approval for an unrelated action. Compromise of
the privileged extension or relay can affect the entire connected vault even
when individual transfers are small. Never send vault keys, provider tokens,
seeds or signing keys to the guest. Page scripts and observers may still see
values entered into a page.

## Choosing an account

The owner decided on 2026-12-24 that the agent learns when a sign-in stops
because several accounts match, and that it chooses one by the ID of its vault
item. Nothing has to be named beforehand. This replaces the earlier rule that no
candidate leaves the extension
([pateat#2190](https://github.com/risu729/pateat/issues/2190)).

```text
execute({ script: "await page.goto('https://login.example')" })
  -> tabs: [{ tab, title, signIn: {
       site: "login.example", state: "choose_account",
       accounts: [{ id: "81bc...", name: "Work", username: "a@login.example" }] } }]
execute({ tab, accounts: ["81bc..."], script: "await page.reload()" })
  -> Pateat signs in with that item in the same browser
```

[Pateat](https://github.com/risu729/pateat/blob/main/docs/architecture.md#managed-catalog-sessions)
asks the task's object which items are named and tells it why a tab waits. The
object [answers both itself](../../runtime/accounts.ts), so neither reaches
Recludat. The site cannot read them, because nothing of it is written into the
page.

- `accounts` is a list of up to 20 items. It replaces the earlier one in the
  same turn as the operation is admitted, so a refused or repeated call changes
  nothing. It is kept for the whole task, also while no browser runs.
- A notice carries the list that Pateat knew. If the list has changed since
  then, the reply hides `unknown_account`, and `choose_account` if it offers an
  item that is now named. An answered question so disappears at once. Notices of
  other tabs stay, because Pateat repeats one only when its page changes.
- Notices belong to one browser. They name a tab by Chrome's number, which the
  [test of the built image](../../runtime/built.ts) compares with the number
  from `browse`.
- The names and usernames of the matching items reach the agent. Passwords,
  codes and items of other sites do not. The item that is the owner's saved
  default for the site has `default: true`.
- Pateat still decides whether an item belongs to the site and may be used. An
  item of another site changes nothing on this one. An ID that Pateat cannot use
  at all stops every new sign-in with `unknown_account` until it is corrected.

Pateat decides after the page has loaded, so the reply to the first `execute`
can come too early. `status` shows the notice then. Pateat asks these questions
since 0.2.0.

## Learning how a sign-in ended

Until 2026-12-26 a reply had `signIn` only while Pateat waited for a choice. On
that day at 13:43 and 13:47 UTC three sign-ins to real sites ended with
`retry-limit`, for which Pateat's code sends no notice. Several matching
accounts with a saved default were silent too: Pateat used the default. The
owner asked that the agent notices both, and approved the following at 14:08
UTC.

A tab has `signIn` while it changes what the agent does next, and since January
2027 also after a sign-in that worked:

| State | Meaning |
| --- | --- |
| `running` | Pateat signs in. It goes, or another state replaces it, once that ends. With a `reason`, such as `captcha-shown`, it waits for a person, except at `challenge` ([below](#a-challenge-can-pass-by-itself)). |
| `failed` | The sign-in ended without success. `reason` has Pateat's code, such as `retry-limit`. |
| `not_started` | Pateat saw a login form and cannot start. `reason` says why. `origin-busy` means that another tab signs in to the same site, waits for a person there, or did not finish its sign-in. |
| `signed_in` | Pateat has confirmed that the sign-in worked. `item` is the vault item it used ([below](#a-sign-in-that-worked)). |
| `choose_account`, `unknown_account`, `rejected`, `stopped`, `paused` | As [above](#choosing-an-account). |

A tab without a login form and a tab that was signed in already have none.
Pateat cannot tell a login page that it does not recognize from a page without
one. The description of `execute` therefore asks the agent to look for a login
form without `signIn`.

- A `reason` is a code of Pateat's log, which has no text of a page. Lustret
  refuses a sentence, and a refused notice also ends the earlier one of its tab.
- The browser stays open while a login runs, and then for at least two more
  minutes, so that the agent can see how it ended. `status` alone does not keep
  it open.
- `running` ends after 15 minutes for each login, in case Pateat stops without a
  word. Its longest wait for a code takes ten. With a `reason` it has no such
  end, and does not keep the browser open.
- The page of a task shows the owner the same states in Lustret's own panel,
  without the names of accounts, and `running` only with a `reason`.

### A sign-in that worked

Until January 2027 a sign-in that worked left nothing in a reply, as if none had
happened. In a run on a real site on January 2, 2027, the tab was the same
before the sign-in and after it, with only `running` in between. The owner
decided on that day that the agent learns of the success, and with which
account:

```text
status({ task })
  -> tabs: [{ tab, title, signIn: {
       site: "login.example", state: "signed_in",
       item: { id: "81bc...", name: "Work", username: "a@login.example" } } }]
```

- `username` is `null` only if Pateat cannot read it or its settings leave it
  out. The name alone does not tell two accounts of one site apart.
- It stays until the next operation is admitted, which can sign out or go to
  another site, until Pateat tells something else of the tab, or until the
  browser ends. A refused or repeated call does not remove it. Nor does Pateat's
  empty notice, which it also sends when the tab goes on to its next page.
- It is not a promise. Pateat can take it back with another state if the login
  form returns. The description of `execute` tells the agent to believe the page
  if that still asks for a login.
- Its absence does not mean a failure. Pateat tells only a success that it has
  confirmed, and the agent can have missed it behind its own next operation.
- It is kept in memory only and does not keep the browser open. The owner's page
  shows the site and "signed in", without the item.

### A challenge can pass by itself

Measured on December 26, 2026, with Pateat 0.6.0 and one account of GitHub named
in `accounts`. In one run Pateat pressed "Sign in with a passkey" at 16:06:11
UTC, the tab had `running` with `challenge` at 16:06:23, and the page sent the
passkey's answer at 16:06:25. By 16:06:31 the account was signed in and `signIn`
was gone. Nobody had acted. Three of the four sign-ins from 15:59 UTC on showed
`challenge` in this way. In the fourth no reply had it.

The agent therefore waits for a minute at `challenge`, and calls a person only
if the page still asks for something. The minute is a choice, not a measurement:
the browser stays open for three minutes after the last script. No sign-in with
a mailed code was measured. Pateat also says `challenge` where only a person can
go on, such as for a code that it cannot get, and such a sign-in loses that
minute.

A message drawn into the site's page was considered and rejected. The site could
remove it or draw one of its own to direct the agent, it can cover what the
agent wants to click, and an agent that reads neither the page nor a screenshot
would miss it.

## Automatic delivery without a cross-repository writer

The original
[extension release workflow](https://github.com/risu729/pateat/blob/5e4411fe3c292f4f15e23b2a496dd28daac04b8a/.github/workflows/release.yml)
uses a release PR and publishes a ZIP and checksums. The
[release procedure](https://github.com/risu729/pateat/blob/5e4411fe3c292f4f15e23b2a496dd28daac04b8a/docs/delivery.md#L301-L337)
distinguishes release authorization from routine PR merging. A ZIP alone
cannot establish the managed extension's signed ID or its update path.

The
[Pateat packer](https://github.com/risu729/pateat/blob/b8eaeedb467585664f2e7c77fb84ec733ee83170/docs/delivery.md#managed-extension-packaging)
and [Lustret verifier](../../managed/README.md#evidence-and-release-checks) have
since been tested together with synthetic releases, and the verifier accepts the
first real one, v0.1.0 of 2026-12-24. The offline checks do not establish
publisher identity or activate a browser session.

Build both flavors at the same commit, version and tag. The ordinary ZIP
retains its ID. For the managed CRX, generate a fresh key once per release
and discard it after signing. Publish the CRX with the ZIP and SHA256SUMS,
corresponding sources, license notices and build instructions in one immutable
release. An agent can merge the release PR after both builds and their tests
pass.

Lustret reads releases without write access to Pateat. Pin a real tag and the
SHA-256 of its exact managed CRX. Renovate can update both together, including
major versions. Limit the zero-day release age exception to this dependency.
Automatic adoption requires enforced CI on the exact PR. The owner accepted
automatic updates and a new signing key for each release on 2026-12-23. The
[Renovate configuration](../../.github/renovate.json) reads the pin from
[`managed/pateat.lock`](../../managed/pateat.lock) and merges updates after CI.
The required CI check [downloads the pinned release](../../managed/fetch.ts)
and runs the [verifier](../../managed/README.md). Never keep the file without
that step. The deployed Lustret does not use the release yet.

CI checks the tag, that GitHub reports the release as immutable, the actual
bytes, signature, signed ID, version and permissions. It does not check the
tested commit, the publisher or the compatibility. Before the deployment uses
the pin, decide which of these CI must check as well, because updates merge
without a person, and let a change of the pin
[deploy](../../.github/scripts/contents.sh). A change to the source or
permissions requires separate review. A valid signature from a new key alone
cannot identify the publisher. The
[updater tests](delivery-controls.md#update-discovery) include an unchanged
digest after a version change.

Use a versioned
[static asset binding](https://developers.cloudflare.com/workers/static-assets/binding/)
for the verified CRX. Route requests to the Worker first, deny public asset
access and check the
[file size limit](https://developers.cloudflare.com/workers/platform/limits/).
When the verified copy is missing or outdated, the Durable Object reads the
fixed path after guest startup, streams it to a fixed guest command via
[exec stdin](https://developers.cloudflare.com/containers/api/durable-object-container/#exec)
and checks completion before starting Chrome. Recheck cached bytes on each
launch. Keep running guests pinned. A Pateat-only update leaves the guest
image digest alone.

The [private launch helper](../../runtime/managed-package.ts) and
[installer](../../guest/README.md#installing-managed-pateat) now implement the
local check and bounded transfer. The
[trials](delivery-controls.md#getting-the-managed-crx-to-the-guest) separate
browser behavior from the delivery mechanism. They leave the release source,
production bindings, process restrictions and authorization of the running
extension to the integration stage.

Install the CRX locally through
[Linux external extensions](https://developer.chrome.com/docs/extensions/how-to/distribute/install-extensions#linux).
Update the external version and remove the old ID's installation record before
Chrome starts. Accept requests from this release's ID only. An old extension may
execute during startup. Refuse a profile with revoked or untrusted code. Verify
the running build before enabling browsing or login. Test on fresh and restored
guests with pairing, automatic sign-in, isolation, live edits, failures and
rollback.

Do not depend on a prior extension ID, local extension state or an update
event. Resume with synchronized settings, account choices, exclusions and
confirmed field mappings. A device-only mapping may be lost before its first
successful login and sync. Never guess an unconfirmed field. Website state
has a separate lifecycle in the Chrome profile. Keep the previous verified,
compatible and unrevoked set available for recovery. Never lower a revocation
floor. Stop if no set qualifies.

See the [guest build and rollout](delivery-controls.md#guest-image) for the
separate image lifecycle and the
[distribution study](https://github.com/risu729/recludat/blob/8b42c4415949c956a44bedced03027ed4284a72c/docs/research/recludat-distribution.md)
for historical alternatives. Recheck licenses of the exact combination under the
[public repository policy](https://github.com/risu729/handbook/blob/main/development/licensing.md).

[Browser research](./)
