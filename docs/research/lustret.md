# Lustret browser service design review

December 22, 2026 JST. This is a design review for
[Lustret](https://github.com/risu729/lustret). The project has no deployed
browser service at this checkpoint. The interfaces below are candidates unless
the text records an owner decision.
[Browser measurements](./) cover individual components.

## Scope

Run Linux Chrome Stable on demand in Cloudflare Containers. A fixed image
provides a reproducible base. Keep Chrome alive between calls in a task.
A compatible Container snapshot can cache a named profile. An incompatible
profile starts a new generation under the same ID. The files of a task are in
plain folders of its Container and are copied to a bucket. See
[file transfer](lustret-files.md).

A caller authorized to use the browser may reuse a known profile across
conversations, clients and jobs for the same owner. Only one task at a time
can use it. Tasks retain separate tabs, files and execution state. A fresh
unnamed profile is available for one task. Pateat applies its existing login
settings to both kinds. No extra per-site or per-job allowlist is planned.
Normal pages stay visible during login. When an action requires a person,
return the reason and stop. The owner can then
[act in the same browser](takeover.md).

[Managed Pateat](lustret-pateat.md) owns login. The browser API has no vault
tools, enrollment operations or arbitrary vault RPC. Browser development,
including synthetic login tests, can proceed independently of Recludat MCP.

A new generation may need a fresh sign-in. Let Pateat follow its ordinary
login policy, including supported MFA. Respect client and service rules and
stop when owner interaction is required. A successful login never authorizes
an unrelated submission or purchase.

## Candidate boundaries

| Component | Responsibility | Keep outside this component |
| --- | --- | --- |
| Access and the MCP Portal | Authorize the owner and select the upstream server | Browser state, credentials for visited sites |
| HTTPS Worker | Discover tools and forward bounded browser requests | Raw storage, guest administration, VPC access and vault bindings |
| Private runtime | Own the task, exclusive profile lease, lifecycle, execution and transfer records | Public routes, caller-supplied shell commands, arbitrary service bindings |
| Container | Chrome, the browse extension and relay, managed Pateat and the files of the task | Durable provider keys, account-wide credentials, other tasks' files |
| Private adapters | Handle one purpose per interface, such as answering a managed login request or committing a transfer | General HTTP forwarding to privileged services |

The split describes authority. It does not prescribe a separate Worker or
Durable Object for each row. Since 2027-01 one Worker has the
first three, because a compromise of a separate public one could still operate a
logged-in browser. Limit what each private handler accepts, bound resource use,
and provide a way to stop current runs and invalidate old handles outside
the guest. Keep private routes, preview URLs and development subdomains off.

Use the existing owner Access policy and managed OAuth. Validate the
[signed assertion](https://developers.cloudflare.com/cloudflare-one/identity/authorization-cookie/validating-json/)
at the Worker, including issuer, audience, expiry and owner subject. Check the
[actual callback](https://developers.cloudflare.com/cloudflare-one/access-controls/ai-controls/mcp-portals/#upstream-oauth-callback-urls)
before registration. Test upstream authorization, tool visibility, client
grants and effective calls independently. A shared upstream owner credential
does not identify a conversation, prove the request came through the Portal
or distinguish someone who acquired another task's session reference. Test
anonymous access outside any device or browser sign-in. See the
[Portal experiments](https://github.com/risu729/handbook/blob/main/research/mcp/portal.md).

## One external transport

Target
[MCP 2026-07-28 over Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http)
at `/mcp`. The
[shared policy](https://github.com/risu729/handbook/blob/main/development/mcp-version.md)
requires only this version. There is no requirement for an externally exposed
stdio service. Verify discovery, method and tool headers, metadata, origin,
caching and cancellation on both sides of the actual Portal before claiming
compatibility. If an intermediary requires a different version, record the
failing exchange with synthetic data and revisit that boundary. Keep discovery
and tool listing independent of Chrome startup, profile access and login. A
stateless HTTP handler can use durable task state.

The [timing study](runtime.md) used a short-lived browse CLI communicating over
standard input and output **inside the guest**. This is one possible
implementation of a local call. It does not determine the wire protocol for
Lustret clients. To avoid MCP stdio inside the guest too, evaluate a private
adapter for
[the relay's local HTTP API](https://github.com/anomalyco/browse/blob/03878e2156992152473bb5ad8886de7d7aabb35c/rust/crates/browse-relay/src/serve.rs#L499-L568).
It must pair and authenticate, allow only fixed operations, route cancellation
to the same call, handle output limits and keep the relay inaccessible to pages.
Compare it with the CLI. A custom persistent adapter saved about 5 ms for one
tiny warm call. The v0.4.0 measurement does not establish the behavior of
[v0.5.1](https://github.com/anomalyco/browse/releases/tag/v0.5.1), which
[changed its script engine](https://github.com/anomalyco/browse/blob/v0.5.1/rust/crates/browse-script/src/lib.rs).
If using the CLI, fix the binary, arguments, working directory and environment.
Pass JSON on stdin, drain both outputs with bounds, match request IDs, keep
stdin open for the response and check process termination.

The
[Portal](https://developers.cloudflare.com/cloudflare-one/access-controls/ai-controls/mcp-portals/)
negotiates its upstream and downstream versions independently. For the
[Agents handler](https://developers.cloudflare.com/agents/model-context-protocol/apis/handler-api/#compatibility-with-legacy-clients),
test `legacy: "reject"` and explicitly validate the requested version. Compare
`MCP-Protocol-Version`, `Mcp-Method` and applicable `Mcp-Name` with the
[request body and metadata](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/5f5440bb26a62e2cf3440b92da5a667efa03b267/docs/specification/2026-07-28/basic/transports/streamable-http.mdx#L253-L295).
Serve `server/discover` and `tools/list` with suitable cache scope and TTL. Do
not require a prior discovery call. Exercise cancellation by disconnecting the
response stream and ensure old initialization requests are rejected.

In a separate in-memory test with Node 24.22.3 and
`@modelcontextprotocol/server` 2.6.0, the handler accepted 2026-07-28 only.
Legacy initialization and missing or mismatched method, tool name or version did
not invoke the tool. Watching after return misclassified 9/9 successful SSE,
auto and JSON calls as cancelled. Removing the listener on completion reduced
that to 0/9. The active handler detected 12/12 request aborts and SSE read
cancellations. See
[the cancellation study](https://github.com/risu729/handbook/blob/main/research/mcp/cancellation.md).
Verify propagation through the actual Portal, Worker, Durable Object and guest
separately.

## What a caller needs

| Tool | Expected behavior |
| --- | --- |
| `open_session` | Accept the ID of a profile, or the name of a new one. Return an opaque task reference, the profile's ID and the initial operation ID without waiting for Chrome, which starts in the background. Losing this reply cannot submit a site action. |
| `list_profiles` | Return the ID and name of the owner's named profiles with the last use and whether a task uses each one. Do not start a guest or return tasks, tabs or site data. |
| `execute` | Accept a task, operation ID, script and optional tab, by default that of the last script. A deliberate repeat also names the unknown operation. Acquire the chosen profile on first use, unless the early browser holds it. An optional argument requests a bounded extension of the idle limit. Another names the vault items that Pateat uses from then on. Return bounded results, tab handles with a sign-in that waits, screenshots, artifacts and the next operation ID. |
| `status` | Recover progress, unknown outcomes, open tabs, sign-ins that wait, files and the next usable ID without extending the lease or starting a guest. Wait up to 40 seconds for the end of an operation that still runs, but not for a takeover. |
| `cancel` | Identify the target operation separately. Report what stopped and what remains unknown. |
| `close_session` | Close the task. Explicit close ends access to an unnamed profile. |
| `create_upload`, `create_download` | Reserve a transfer in the same task. Support input before the first action. Output requires a committed file. |
| `clear_site_data` | Delete one site's data in the task's profile with the scope of the [site reset](#isolation-and-recovery). |

The owner chose this set on 2026-12-23. `execute` is the only tool for operating
pages. The others support it. The exact arguments and results are proposals. An
unnamed profile can resume only after a
[clean idle stop](#unnamed-profiles). The owner chose on 2026-12-23 to keep
completed files available for 24 hours after a task ends. Access then needs
the owner's authorization and the original task reference. Issue short-lived
links on demand. Closing a task keeps this access. Discarding or revoking the
task ends it at once. How a caller discards a task is open.

The [Worker](../../mcp/) implements this interface with a fixed schema for every
argument and result. It checks the Access assertion, accepts MCP 2026-07-28 only
and passes each call once to the
[object of the task](#one-durable-object-per-task). Choices made there, all open
to change:

- Each argument has its own description, and that of `script` lists what the
  code can use. Every tool description works without the server's instructions,
  because on 2026-12-26 Claude Code showed only the start of the Portal's
  combined instructions, without those of Lustret. It also
  [cuts](https://code.claude.com/docs/en/mcp#for-mcp-server-authors) a tool
  description after 4,096 characters, or after 16,384 if the tool comes from a
  tool search. In 36 simulated conversations each with Claude Opus 5.6, the
  texts before this split passed 35 of 36 checks and the new ones all 36. The
  one failure came from the check itself. With the new texts the task was closed
  in 16 conversations instead of 7. No other model or client was tried, and
  small corrections after a review came later.
- A call with wrong arguments is refused with the name of each one and the rule
  that it breaks, such as `keepOpenMinutes: must be at least 3` or
  `task_id: unknown key`. An argument can be a script, so the text never repeats
  a value. The owner chose this on 2027-01-02. Until then the text was only
  `Invalid arguments`, and twice in six days the same kind of wrong call came
  again within a minute.
- `open_session` takes the name of a [network](../deployment.md#sites). A saved
  profile keeps the last choice, because a site can end a login that moves to
  another address. An unknown name is refused, also if a later release no longer
  has the network of a profile.
- `create_upload` and `create_download` return
  [links that need no login](lustret-files.md#links-for-the-client).
- `clear_site_data` deletes nothing on the first call and does not use the
  operation ID. It returns the domain in ASCII and Unicode. A second call with
  the same ID must repeat that domain in `confirm`.
- `execute` can keep the browser open for 3 to 30 minutes without use.
- The runtime can refuse only before it admits an operation, with one of a few
  fixed reasons that tell the agent what to do. After that every reply carries
  the operation's phase. The result counts as an error unless the operation
  completed without one and needs no person.
- A refusal because another task uses the profile also says whether that task
  runs an operation, is idle or is returning the profile. For an idle one it
  names the time when the save begins unless it is used again. If that
  task gives no answer in five seconds, the refusal says so. It says nothing
  else about that task. The owner chose this on 2026-12-24.
- For a call that names a task, any other error or malformed reply is withheld
  and reported as an operation that may have run.
- The Worker answers after 45 seconds at the latest. The agent then calls
  `status` or `cancel`. `status` waits up to 40 seconds for a script or a site
  reset that still runs, but not for a takeover. Before 2026-12-27 it answered
  at once. In a task of that day 13 to 48 seconds then passed between the end of
  a script and the start of the next one, against 5 to 6 after a script of less
  than 45 seconds. If `status` names the last operation, it also returns the
  result of its script. The task's object keeps that in memory only, until the
  next operation or takeover. The object can lose it once the browser has
  stopped, and loses it in a restart.

On the private side a Durable Object must own an admitted operation
independently of the call, because Cloudflare can stop the work of a call whose
client has left. The [ledger](../../runtime/operations.ts)
stores whether a completed operation ended with an error or needs a person, so
that `status` can tell after a lost reply. It names the reason of every refusal.

### One Durable Object per task

The [session](../../runtime/session.ts) is the object of one task. It
implements every tool except `list_profiles` against an interface for the guest.
The
[session trial](runtime.md#running-a-whole-task) ran it with real Chrome and
browse. The
[container adapter](../../runtime/container.ts) starts, saves and stops the
object's Container through
[Cloudflare's API](https://developers.cloudflare.com/containers/api/durable-object-container/).
Only synthetic Containers have run it.

The [Worker](../../runtime/worker.ts) joins these parts. It creates a random
task ID and passes each call to the object of that task. A second class holds
the owner's browsers and profiles. The [test](../../runtime/worker.test.ts) ran
it in the local Workers runtime with a synthetic guest. The records are deleted
together with the [files of the task](lustret-files.md#the-files-in-the-guest).
Asking for an unknown task creates an empty database. The records contain the
profile's name, a saved copy's handle until the profile returns, the names of
files and for every operation its IDs, its outcome and an unkeyed SHA-256 of its
input. A guessed site or short script can be confirmed from that digest. Scripts
and results are not stored, except for the message of a script that asked for a
person and the address of its page without the query. The same goes for the
address of the [last page](takeover.md#going-on-after-a-stop) of a browser that
has stopped, until the agent acts again.

- An admitted operation runs as the object's own pending work. An alarm every
  minute renews that work and the connection to Chrome.
- The first script takes one of [five browsers](../../runtime/browsers.ts) and
  its named profile before the operation is admitted. A refusal leaves the
  operation ID and a saved profile unused. Both return only after a confirmed
  shutdown.
- Since 2026-12-27 a new task does that already when it opens, and starts the
  browser. In the logs the first script came at least 4.5 seconds after
  `open_session`. This is only a head start: if the browser is refused, fails or
  is not used for three minutes, the first script starts one as before. Nothing
  has happened in such a browser, so it ends without a save and a named profile
  keeps its copy. It also ends as soon as a script of another task needs its
  profile or the last of the five browsers. The owner's list of tasks does not
  show it, but the statistics count its time. At the
  [prices](#load-and-cost-checks) below, one that nobody uses costs 0.004 to
  0.011 USD.
- `cancel` waits for the guest. A confirmed stop keeps the browser and marks the
  operation unknown. The reply lists the open tabs, so that the agent can check
  the page. Without a confirmed stop within 30 seconds the task ends, because
  nobody knows what the browser still does. Losing the browser at any other time
  also ends the task. The guest is stopped in both cases and an alarm repeats a
  failed stop.
- The idle time starts at the end of a script. `keepOpenMinutes` applies until
  the next one. After a script that asks for a person it is at least ten
  minutes. A [sign-in that runs](lustret-pateat.md) keeps the browser open
  longer.
- The Container starts without internet access. A prepare step registers the
  [site relay](lustret-files.md#the-site-relay) and the task's storage before
  Chrome starts. Then it installs managed Pateat and starts the screen at the
  same time, and Chrome once both are ready. Files of an earlier browser of the
  task arrive meanwhile.
- A
  [snapshot](https://developers.cloudflare.com/containers/guides/snapshots/#create-a-container-snapshot)
  includes the image that it was made from. The saved copy names that image.
  After an image update the next start uses the new image and
  [moves the profile into it](profile-updates.md), so that no task keeps an
  outdated Chrome. If that fails, the call is refused and can be repeated.
- A confirmed shutdown means that Cloudflare no longer reports the Container as
  running. A trial must check how that behaves when the connection to the
  Container fails.
- Tab handles are random and die with the browser. Chrome can reuse its own tab
  numbers after a restart.
- A start may take two minutes, or four with a saved copy, a script ten and a
  save five. A script is then stopped as with `cancel`. The other two end the
  task. A site reset cannot stop and may go on for 90 seconds after a `cancel`.
  All limits here are proposals to bound the cost.
- One [browse client](../../runtime/script.ts) runs per script. A script
  without a tab goes on in the one of the last script, where the refs of its
  snapshot still count. After a handoff that is the tab that asked for the
  person, or the page that the owner opened again. It gets a new tab if that one
  has closed, after a restart of the browser and with `tab: "new"`. Until
  2026-12-30 each script without a tab got a new one, and agents that split a
  login over several calls
  [lost their page](https://github.com/risu729/lustret/issues/208). A script
  that calls [`handoff()`](runtime.md#running-a-whole-task) ends there within
  about a second, and `personNeeded` is true. The reply has its message but no
  console output. Nothing else sets it until managed Pateat can report it. The
  [owner can then act](takeover.md) in its browser.

The [click timeouts](runtime.md#clicks-that-never-ended) seen with `execute`
disappeared without paced input. Always include a short text result. Recheck the
frame and document after navigation or layout changes. Cover popups, nested
cross-origin frames, DOM and accessibility views, canvas and coordinate input.
Prefer events and observable conditions for waiting.

Authenticate before resolving any handle. Issue unpredictable task and operation
IDs. Bind each operation to its normalized input and task. A retry of the same
ID with matching arguments can fetch status. Reject different arguments or
expired IDs. Persist acceptance and the next ID together, then record dispatch
before sending the operation to the guest. Avoid storing raw scripts and
responses to implement replay. Associate tabs with the current run and files
with the task. Avoid global listing of other tasks.

A ledger and a site submission cannot commit atomically. If a client times out
or disconnects, check the operation. The site may have accepted it even if the
CLI stopped. Keep an unresolved outcome visible after cancellation, a new
operation ID, a session restart or a profile restore. Require evidence from the
destination before retrying. The owner confirmed on 2026-12-23 that Lustret must
not retry by itself. It returns the error to the agent. The agent may repeat the
operation in the same task after checking the page, if it says explicitly that
it repeats the unresolved one. Apply the same rule to
delayed background work. New scripts or another profile can still repeat an
action. Neither script inspection nor a successful login establishes
authorization to submit, delete, spend or publish. Recheck the target and the
owner's scope before consequential actions.

The [private SQLite prototype](../../runtime/operations.ts) serializes one
operation per task. Status reports the oldest unresolved operation even after
newer actions. Recovery cancels accepted work and marks dispatched work unknown.
Identical input with a new ID stays blocked until the coordinator verifies the
outcome independently or the agent names the latest matching unknown operation
in `repeats`. Naming it says that the agent checked the page and repeats it on
purpose. A refusal reports the ID to name. The earlier operation stays unknown,
even if the repeat succeeds. A previous ID only returns status and a result that
is still kept, even after reconciliation. The
[restart trial](runtime.md#streamable-http-on-loopback) uses a fixed button and
a synthetic task. A real coordinator must supply the authenticated scope, check
the current lease, bind normalized inputs, stop the old guest from acting and
restrict who can report reconciliation. Neither the storage API nor the trial
publishes a tool.

Compare the
[cancellation results](https://github.com/risu729/handbook/blob/main/research/mcp/cancellation.md)
with the target transport. Reserve time for the response within the
[Portal's request limit](https://developers.cloudflare.com/cloudflare-one/access-controls/ai-controls/mcp-portals/#known-limitations).
The portal ceiling was 60 seconds at the time of the study. A 45-second response
budget is a test candidate. Keep long transfers and profile saves independently
observable. Reconcile lost completion messages using durable state and a bounded
deadline. Killing the client or returning from a Worker request cannot prove
guest shutdown.

### Building the Worker

The [configuration](../../cloudflare.config.ts) names the Worker
`lustret-runtime`. It declares no public address. The `Task`
object chooses the image and size of its Container at each start, and
Cloudflare's SSH access to the Containers is off. `mise run check:worker` and
`mise run check:runtime` build the Worker and validate the upload without
credentials. The second one also builds the browser image and
[runs everything together](../../runtime/built.ts): an MCP client, the Worker
in the local Workers runtime and the image in Docker. Chrome runs a script,
returns a screenshot and is saved under a named profile. A second task then
starts from that copy. Another task keeps a download in its
[folder for files](lustret-files.md#the-files-in-the-guest). One reaches a
synthetic site through the [site relay](lustret-files.md#the-site-relay). One
installs a synthetic extension, which alone reaches a
[synthetic vault and service](lustret-pateat.md#startup-and-subsequent-reads).
Another installs the pinned Pateat, which asks the same service for its
settings.

This check has limits. Docker's default filter forbids the user namespaces that
Chrome's sandbox needs, so the test
[turns it off](../../runtime/engine.ts). The Containers reach no real site. The
check does not compare the contents of the saved profile, and it does not prove
that the image runs in a Cloudflare Container. A
[test on Cloudflare](lustret-files.md#the-earlier-check-in-the-worker) covered
the way to real sites, before Lustret connected to them by name.

## Isolation and recovery

The
[Container exec API](https://developers.cloudflare.com/containers/api/durable-object-container/#exec)
can grant substantial Linux capabilities even when a user is specified. Check
supplementary groups, capabilities, `NoNewPrivs`, actual access to file
descriptors and mounts and the renderer sandbox for each process role. Run
Chrome as a non-root user with a dedicated data directory. The earlier
[timing environment](runtime.md) and [sandbox observations](persistence.md)
establish different facts. Treat the guest as one trust boundary.

The [private launch path](../../guest/README.md#running-a-guest-command)
now requests a non-root role, drops capabilities and checks the Linux
process status before starting either the package installer or the Chrome
supervisor. These checks run in the guest. Verify the real deployment
before relying on them. A new process launched independently can still
receive capabilities from the platform. Keep the same restrictions on
every future command and on restored guests.

The
[browse tool selector](https://github.com/anomalyco/browse/blob/v0.5.2/README.md#tools)
limits advertised tools. Inspect what scripts can actually reach, including the
[debugger's child targets](https://developer.chrome.com/docs/extensions/reference/api/debugger),
network events, console, recording, temporary files and page scripts. Exercise
redirects, extension contexts, service workers, guest loopback and private
pipes. A regular expression over script text cannot enforce isolation. Do not
expose raw CDP, a shell, unrestricted files, privileged tabs, relay
configuration or other extensions. Ordinary pages can still observe typed values
and make authenticated requests. Review
[browse's security assumptions](https://github.com/anomalyco/browse/blob/v0.5.2/README.md#security).

Choose one lease authority per owner and logical profile. Keep routing,
image and caller out of the lock key. Separate temporary and named profiles.
Acquire a fresh run generation before external I/O and check ownership after
each asynchronous step. Serialize execution while allowing status and cancel.
Reject competing tasks while starting, draining, saving or stopping. After
restart, reconcile the lease with the live guest. If shutdown cannot be
verified, quarantine that run. When using a Durable Object, account for
[one alarm per object](https://developers.cloudflare.com/durable-objects/api/alarms/),
duplicate delivery, retries and the Container inactivity deadline.

1. Restore a compatible snapshot or open a clean generation. Check versions,
   authorization, settings and revocation before enabling site traffic.
   Invalidate the previous automatic restore pointer before allowing changes.
   A crash after logout must never resurrect the earlier signed-in state.
2. Close tasks to new calls and resolve outstanding transfers. Retire run
   credentials, close tabs, quit Chrome cleanly, stop the relay and delete the
   files of the task. Keep run and transfer credentials, provider keys, control
   state and recordings outside the writable root filesystem from startup.
   Treat persisted site sessions as sensitive profile data. Inspect history,
   crash artifacts and pending background submissions before reuse.
3. When saving is allowed, capture the stopped browser's disk state while the
   guest manager is still alive. Commit only the current owner's verified
   generation. Release the
   lease after stopping the guest. Reject late saves and stale callbacks.
   [Snapshot chains](storage.md) can retain parent dependencies. Benchmark
   a fresh baseline before changing images or retiring long chains.

Distinguish closing a task, clearing a site's data, resetting the whole profile,
denying restore and revoking the session on the remote site. Cookies are only
one part of a site's login state. Account for origin and partitioned storage,
IndexedDB, CacheStorage, service workers, pending sync, open documents,
in-memory tokens and Pateat automatically signing in again. Stop relevant
network and login activity before a reset. Specify effects on siblings, other
profiles and shared jobs, then test recovery after restart. Check the initial
copy of session storage from an opener separately from tab restoration. Include
HTTP caches, site permissions, extension state and a late response setting a
cookie. [Initial tests](local-controls.md) and
[later controls](browser-controls.md) found different cookie deletion scopes and
surviving storage classes.

The owner decided on 2026-12-23 that a site reset should basically match what
Chrome's own settings page deletes for a site. The
[delete button](browser-controls.md#what-chromes-own-delete-button-reaches)
covers the registrable domain and every host under it. It removes cookies,
storage, service workers and data embedded in the site's own pages. It also
resets permissions, including those of other sites embedded in its pages. It
keeps the site's data embedded in other sites and the
sessionStorage of tabs that stay open.

The remaining choices are proposals. They are implemented and open to change.

- `clear_site_data` runs as an operation of the task. It starts the browser if
  necessary and restores the profile first.
- The [runtime](../../runtime/site.ts) shows the registrable domain in ASCII
  and Unicode before the deletion. A private suffix such as `github.io` counts
  as a public suffix. It refuses a public suffix, an IP address and a host
  without a dot.
- The [guest](../../guest/supervisor/src/reset.rs) closes the task's tabs of
  that site first, so that no page keeps its sessionStorage or writes during the
  deletion. A `beforeunload` handler cannot prevent that. An `about:blank` popup
  of the site stays open. So does a tab that has moved on to another site. Going
  back in it can bring the old page with its sessionStorage and scripts back.
- It then makes the [same calls](../../guest/supervisor/src/reset.js) as the
  button in Chrome's settings instead of using a cleanup extension or a list of
  storage calls. It waits until that page would show no data of the site any
  more.
- A request that outlives its page, such as an analytics beacon, can set a
  cookie after the reset. So can a navigation that another site has started. In
  a test both restored a cookie. Check the page before relying on the logged-out
  state.
- The operation ends as failed if a tab does not close, if data remains or if
  Chrome's own list of suffixes splits the domain into several sites. In the
  last case the tabs are closed and nothing is deleted. A failed deletion is
  never broadened.

A reset removes only the browser's copy of a login. The site's server may still
accept that session elsewhere. A tab of another site that embeds this one stays
open and keeps that embedded data, as in Chrome.

### Named profiles

Authorized clients, conversations and scheduled jobs can share a known
profile of the same owner. Lustret issues a random ID for each new one, and
only that ID selects it. The name is what the agent has called it. It is only
shown, and several profiles can have the same one. The owner decided this on
2026-12-26. Until then the name selected the profile, so two conversations with
the same name in mind shared one without knowing. The profiles from before
were given up. A profile does not select vault permissions, settings or a
network. Keep tabs, files and operation receipts task-local.
Only one task at a time can use it. See the
[evaluation of concurrent use](concurrent-tasks.md).

One private [Durable Object per owner](../../runtime/browsers.ts) counts the
running browsers and holds the saved copy of every named profile. The first
script of a task borrows the profile under a new random ID. The profile returns
only after the guest is confirmed stopped. If a script or the owner has used the
browser, its new copy replaces the earlier one, also if there is none. A crash
after a logout therefore cannot bring the earlier login back. A timeout alone
never returns a profile. A repeated or late message cannot affect a later run. A
copy that Cloudflare may already have deleted is not used.

A profile that no script or owner has used for 29 days is deleted, because
Cloudflare deletes its copy after 30. The owner chose this on 2026-12-26 over a
button that deletes one. Without a copy, for example after a crash, the same
time counts from the last use. A profile that never had a browser goes after
three days. A task that has asked for a profile within three days still finds
it, but then without the logins of a copy that is too old. If it was used, a new
copy starts the time again.

An idle save returns the profile as well. The task keeps its ID and borrows the
newest copy again for its next script. Another task can use the profile in
between. `close_session` stops a running script, saves the profile and then ends
the task. Without a confirmed stop within 30 seconds nothing is saved.

The owner accepted two consequences on 2026-12-23. After a crash the
previous saved copy stays unused, so sites may need a new login. The next first
result then has `loginsLost`. After an
unconfirmed shutdown the profile stays unavailable until the controller
verifies that the guest stopped. After an image update the runtime
[moves the profile](profile-updates.md) into the new image.

A snapshot contains the whole file system. Outside Chrome's profile, another
task must not find what a script left there. browse lets a script write below
`/files` and into new folders in `/tmp`, whatever its file roots say. The
runtime [empties `/files`](lustret-files.md#the-files-in-the-guest) after Chrome
has ended, and there is no save without that. The supervisor deletes the guest's
own files in `/tmp` after Chrome and browse ended. It confirms the close only if
that worked, and there is no save without a confirmed close. The controller
waits 30 seconds for a close. Deleting 30,574 small files took about 2 seconds,
so a script that leaves several hundred thousand files can lose the save. In a
local trial on 2026-12-23 a copy then held Chrome's profile, its font cache, a
crash folder without reports and nothing in `/tmp` but process IDs of the local
runtime. A way to invalidate a saved copy after a revocation is missing.

The [session trial](runtime.md#running-a-whole-task) passed one named profile
from one task to another. An earlier loopback trial on 2026-12-21 UTC used
SQLite-backed Durable Objects in workerd 1.20261216.1. One of 32 competing tasks
got the profile and the others got it only after a clean return. That trial used
an earlier lease with more steps. No trial has used real Containers.

### Unnamed profiles

Save an unnamed profile only when inactivity triggers a clean stop. Allow
the same authorized task to resume it for **24 hours from the last browser
operation**. A new task gets a fresh profile. This restriction does not
change how named profiles are shared. An open form, its contents and
session cookies may be lost. There is no promise of exact tab recovery.

The private coordinator resolves the owner, task and current authorization
generation before every operation. A task is identified by its authorized
handle. Neither the tab nor the conversation title grants access. Never let a
tool choose these internal identities, a snapshot ID, a clock or an idle event.
Keep the authority to restore outside the snapshot.

The [SQLite transitions](../../runtime/unnamed.ts) record an admitted
browser operation as use. Polls, shutdown, saving and restore completion
cannot extend the deadline. During a clean idle stop the coordinator
records the pending save, then commits the verified snapshot handle after
the guest stops. It consumes that handle before starting a restore and
checks the run again before enabling traffic. Reject late callbacks. If
an interrupted restore cannot be reconciled, end that task. A crash
cannot authorize another attempt with the consumed copy.

Explicit close and revocation invalidate the task even before the first
operation or during a save or restore. End it using its original authorization
generation. At the deadline, refuse access and discard the restore
reference on the next check. Leave the stored bytes to
[Cloudflare's normal expiry](https://developers.cloudflare.com/containers/guides/snapshots/#understand-retention),
30 days after creation or the last restore. No deletion service is required.

The [Chrome restart trial](persistence.md#temporary-profile-resumption)
combines isolated browser launches with the coordinator and a simulated
clock. The [local tests](../../runtime/unnamed.test.ts) exercise SQLite across
restarts with synthetic handles. A separate local trial on December 22 JST
used Node 26.15.1, Miniflare 5.20261216.0 and workerd 1.20261216.1 with
a SQLite Durable Object. Eight concurrent resumes yielded one success.
Close raced with start, save completion, resume and restore completion
eight times each. All 32 trials ended closed. Closing before the first
operation also survived a runtime restart. The trial did not test the
task authority, an abrupt host failure, Container shutdown or actual
snapshot retention.

The [private task coordinator](../../runtime/temporary-task.ts) commits
operation admission and profile changes in the same SQLite transaction.
Opening a task does not create a profile. A replay cannot extend its
lifetime or receive a restore pointer. A stop waits for all outstanding
operations, and a pending save blocks new commands even if the client
already knows the next ID. The runtime must verify that the guest is ready
before committing dispatch. A disconnect leaves the task busy. The
runtime can report an interruption only after it has disabled the old
controller and confirmed that the same guest can be used safely. Otherwise
end the task. A new controller closes a task that was restoring. Expiry
and explicit closure retire the next operation ID and clear the pointer
together. The [tests](../../runtime/temporary-task.test.ts) simulate
storage failures during both admission and dispatch.

The [browser controller](../../runtime/browser-run.ts) owns the pipes of
one Chrome run. Each close request carries a new random ID. Saving needs
that ID in the reply, the end of the output and exit code zero. Output
that arrives before the request, or names another ID, fails the run. It
takes the snapshot only after this confirmation and publishes the handle
only after the guest stops and the lease is checked again. A refused idle
stop leaves the task and its browser running. Once the stop has begun, any
failure ends the task without saving. The caller hears about an unconfirmed
guest shutdown and must keep that guest fenced. It also hears when the guest
stopped but the task could not be ended, and must end it first.

Losing the pipes loses the only proof of a clean exit. A Durable Object can
leave memory while its SQLite rows remain. Pending work prevents that for
[at most 15 minutes per operation](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/),
and an incoming event restarts the idle period. The Durable Object must
therefore set an alarm for every minute of the run and call `hold` from it. The
same alarm can check for inactivity. A deployment or a host failure still ends
the connection. The new controller must report the restart to the task
coordinator and stop the guest. That ends a task that was active, saving or
restoring. An idle task keeps its snapshot. See the
[idle connection trial](persistence.md#keeping-the-connection-while-idle).

## Verification and later work

Start with synthetic local operations. Then verify the fixed guest, Linux
permissions, signed extension lifecycle, recovery and
[egress and transfers](lustret-files.md). Test
[managed login](lustret-pateat.md) and actual Portal clients separately. Measure
cold starts, latency under contention, interruptions and bytes per task. Compare
coverage for interactive and scheduled clients. Test rollback, revocation and
log retention before considering a limited account trial. Use synthetic markers
to check Worker logs, relay output, exceptions, crash data, traces, Gateway,
client transcripts, snapshots and CI artifacts. Exclude secrets, full URLs,
request bodies, page data and screenshots from routine logs. The owner accepted
file links there on 2026-12-26, and paths there can hold
[file names](../logs.md#what-is-in-them). An
application retention setting does not control clients.

[Live human takeover](takeover.md) and
[concurrent profile use](concurrent-tasks.md) have records of their own. Keep
acceptance of ordinary downloads, compatibility with Pateat, automatic updates,
exit isolation, cancellation and recovery in the initial design review. A tool
that is still missing an acceptance test should not be marked complete.

### Load and cost checks

The owner chose starting limits on 2026-12-23. Stop a browser after three
minutes without use and allow up to five browsers at once. Adjust these
values after measuring real use. The length of an extension
is open.

Until 2026-12-27 each browser had a
[standard-1 Container](https://developers.cloudflare.com/containers/platform/limits/)
with half a CPU and 4 GiB of memory. On that day Cloudflare's metrics showed two
tasks at the limit of their CPU for nearly their whole time, 10 and 4 minutes,
and up to 3.8 GB of memory in use. Their scripts took up to 98 seconds. The logs
do not say how much of that they waited for a site. A task with a fresh profile
gave:

| Page in front | CPU, of the limit |
| --- | ---: |
| Still page | 14 to 19% |
| Two CSS animations | 102 to 105% |

There `https://en.wikipedia.org/wiki/Tokyo` answered after 0.1 seconds and had
loaded after 8.2. In a local trial Chromium with a window loaded three recorded
pages (that one, its Japanese counterpart and `https://www.yahoo.co.jp/`) with a
limited CPU, three times each. It used Chrome for Testing 159.0.8154.112, Xvfb
outside the limit, a CFS quota on Linux with four CPUs, and no Pateat, relay or
Selkies, so only the ratios count:

| CPUs | Seconds for one page |
| --- | ---: |
| 0.5 | 3.4 to 4.2 |
| 1 | 1.4 to 2.2 |
| 2 | 0.8 to 1.3 |
| 4 | 0.8 to 1.1 |

The owner then chose two CPUs, which is standard-3 with 8 GiB of memory and 16
GB of disk. Production loaded the same live pages once before and once after the
change, each time in a fresh profile:

| Page | Seconds before | Seconds after |
| --- | ---: | ---: |
| `https://en.wikipedia.org/wiki/Tokyo` | 8.7 | 1.8 |
| `https://ja.wikipedia.org/wiki/東京都` | 5.1 | 1.5 |
| `https://www.yahoo.co.jp/` | 13.7 | 6.6 |

A profile saved before the change started afterwards with its data.

The start of the browser was measured in production on the same day, before and
after `open_session` began to start it. Each value is one start:

| Start | Seconds before | Seconds after |
| --- | ---: | ---: |
| Fresh profile | 3.7, 3.9 | 3.1, 3.5, 3.5 |
| Saved profile | 3.2 | 2.6, 8.8 |
| Fresh profile, first start of a new image | 14.3 | not measured |
| Saved profile, first start in a new image | 23.6 | not measured |

It is not known why one saved profile took 8.8 seconds. The start itself is
about as long as before, but it now runs while the agent writes its first
script. In the four tasks that ran a script the first `execute` came 4 to 11
seconds after `open_session` and took 0.3 to 0.5 seconds in all. Before, it took
3.6 to 4.5 seconds when the image was not new. A browser that no script used
ended by itself 3 minutes after `open_session`. The release before these starts
kept the browser image, so no profile had to move into a new one.

By the
[December 2026 rates](https://developers.cloudflare.com/containers/platform/pricing/)
an active hour costs
`3600 × (8 × 0.0000025 + 16 × 0.00000007 + used_vCPU × 0.000020)` USD. That is
about 0.076–0.220 USD before included usage, against 0.038–0.074 before. Twenty
five-minute tasks per day for 30 days would total 50 hours and cost 3.80–11.00
USD at those rates. This excludes the base plan, Workers, Durable Objects, logs,
egress including traffic to storage,
[R2](https://developers.cloudflare.com/r2/pricing/) and any change to snapshot
pricing. Verify the
[announced R2 change](https://developers.cloudflare.com/changelog/post/2026-12-08-r2-pricing-update/)
and current limits before budgeting. Still measure actual active seconds,
vCPU-seconds, bytes, storage lifetime and cleanup backlog. Placement hints do
not guarantee where the guest runs or where data is stored.

Cloudflare charges the memory and disk that a Container has, and only the CPU
that it uses. Cloudflare's metrics of the 257 Containers from 2026-12-27 05:00
to 2026-12-31 13:00 UTC, all of them standard-3 with 8 GiB, gave:

| Most memory of a Container | GiB |
| --- | ---: |
| Half of them, at most | 1.33 |
| Nine of ten, at most | 1.78 |
| 98 of 100, at most | 2.53 |
| The two highest | 3.01, 4.36 |

By their times, both of the highest had a
[large profile that moved](profile-updates.md#a-large-profile-came-too-late)
into a new image. The metric has one value every 10 seconds, and seems to count
the files that Linux keeps in memory, so it does not tell how much the programs
need. They had 1.5 GB or less on their disk. By the logs, scripts ran for about
31% of the time of these browsers. About 30% passed between two scripts and 36%
after the last one, including the idle time and the save.

Since then the guest reads its memory every second, and the
[log](../logs.md#finding-what-went-wrong) has a line `memory used` for a
Container that was started for a browser. It is missing if the measuring failed
or the Durable Object restarted, for example for a release. The Container that
lends an old profile has none. This needs no new image. The first browsers in
production, still with 8 GiB, gave:

| Open pages | MiB without cached files | MiB with them | Killed |
| --- | ---: | ---: | ---: |
| `https://example.com/`, restored profile | 784 | 1440 | 0 |
| Ten tabs, among them a YouTube video, Google Maps, CNN and Amazon | 2880 | 3936 | 0 |

Cloudflare's metric had 3552 MiB for the ten tabs, more than the programs
needed, so it counts cached files. The profile of the first one was saved and
restored with its data.

On 2026-12-31 the owner then chose 4 GiB with the same two CPUs and 16 GB of
disk, a
[custom size](https://developers.cloudflare.com/containers/platform/limits/#custom-instance-types).
At the rates above an hour costs about 0.036 USD less, 0.040 to 0.184 USD. Sites
see 4 instead of 8 in `navigator.deviceMemory`. A
[profile of 306 MiB moved](profile-updates.md#a-large-profile-came-too-late)
into a new image with 4 GiB the same day. If Linux ends Chrome's main process
for want of memory, the task ends and a named profile loses its logins. The end
of a single tab probably leaves the browser running. Look at `killed` and at
`browser ended by itself` in the log.

Production with 4 GiB, minutes after the release, one run each:

| Check | Result |
| --- | --- |
| The profile saved with 8 GiB | started in 2.6 seconds with its data; 656 MiB used |
| `https://en.wikipedia.org/wiki/Tokyo` | 2.0 seconds |
| `https://ja.wikipedia.org/wiki/東京都` | 1.9 seconds |
| `https://www.yahoo.co.jp/` | 1.0 second |
| Ten heavy tabs | 3248 MiB used, 4272 of 4320 filled, none killed |

Ten such tabs left about 1 GiB, so many more of them at once could be too much.

The same day a local trial looked for parts of Chrome that Lustret could switch
off. Chrome for Testing 159.0.8154.112 ran with a window, the flags of the
supervisor and a fresh profile, but without Pateat and the relay. One tab loaded
Yahoo! JAPAN, CNN, `https://en.wikipedia.org/wiki/Tokyo`, Rakuten and a YouTube
video in turn. The figures are the private and shared memory of all processes,
without files, 3 seconds after the last page had loaded. Up to three browsers
ran at once, and the pages differ from run to run.

| Switched off | Runs | MiB |
| --- | ---: | ---: |
| Nothing | 6 | 1479 to 1821 |
| [Back/forward cache](https://web.dev/articles/bfcache) | 5 | 902 to 1451 |
| Spare renderer process | 1 | 1691 |
| Background services, component updates and component extensions | 1 | 1671 |
| GPU process's software rendering, and so WebGL | 1 | 1385 |

With that cache Chrome keeps the pages that a tab has left, for up to ten
minutes. In production a script came back to four of four such pages with their
variables, so Lustret had it too. The supervisor now starts Chrome with
`--disable-back-forward-cache`. Going back then loads the page again. The cache
does nothing for pages in separate tabs: five of them took 2068 MiB with it and
2091 without. The others saved too little to tell from the difference between
runs, and a site can see that WebGL is missing. Three runs each took 35 to 44
CPU seconds with the cache and 34 to 40 without, too close to tell apart.
Cloudflare charges the size of the Container, so this leaves more room in 4 GiB
but does not lower the cost.

Production loaded the same five pages with 4 GiB, twice before and twice after
that release. The most memory in use was 1280 and 1344 MiB before, and 1200 and
1184 after, so the gain was only about 0.1 GiB. It is not known why it was
smaller than in the trial. One more run after the release is left out, because
YouTube asked for a CAPTCHA. A script that went back found the page loaded
again. Right after the release the early start of one of three browsers that
started together failed with `Lost container`. The next `execute` started it.
The log of the six days before has no such line.

[Browser research](./) ·
[Repository ownership of research](https://github.com/risu729/handbook/blob/main/scope.md)
