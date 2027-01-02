# Where browser automation runs

Initial review 2026-12-13 to 2026-12-16 JST. These are candidate designs and
measurements for a remote browser. No particular deployment is required to use
the comparisons. See
[supplementary controls](controls.md)
and the [test data](data/).

## Distinguish the execution environments

In [browse v0.4.0](https://github.com/anomalyco/browse/tree/v0.4.0), the CLI,
relay and browser extension have different lifetimes. A short-lived MCP process
can disappear while the relay and browser remain alive. The relay runs the
submitted automation JavaScript. A page evaluation runs separately in the
context of a document. Navigating away can invalidate the latter even while the
outer script is still running. Closing the MCP input stream is a transport
event, not a command to save a browser profile.

| State | Owner | How to test continuity |
| --- | --- | --- |
| A variable in one automation call | Script execution | Write it, finish the call and attempt a second call without serializing it |
| Page globals, live DOM handles | Current document | Navigate and reacquire elements from a fresh observation |
| Active tab, history, downloads | Running browser | Select the tab explicitly after another call opens a window |
| Cookies, storage, preferences | Profile, subject to browser policies | Close normally, reopen the same isolated profile, check individual markers |
| Job intent and completed operation IDs | Orchestrator | Restart the browser and resume without repeating a completed external action |

A durable task should carry the tab choice, the expected origin and a compact
checkpoint. Avoid replaying a submit after an ambiguous timeout. Reconcile the
durable result first. A separate profile per concurrent writer is simpler than
letting two browsers share SQLite files. A recurring job can have a stable
profile without keeping the process alive between runs.

### Selecting a control surface

- With
  [chrome.debugger](https://developer.chrome.com/docs/extensions/reference/api/debugger),
  an extension attaches to a target and sends supported CDP commands. Target
  changes, nested frames, detach and user interruption all need explicit
  handling. Being able to see a tab does not establish permission to instrument
  a privileged browser page.
- [Puppeteer in an extension](https://pptr.dev/guides/running-puppeteer-in-extensions)
  provides a transport over the browser debugger API. This fits an extension
  with an existing tab. Compare the packaged code, attach lifecycle, frame
  support and required permissions before adding a second control channel.
- [Playwright](https://playwright.dev/docs/browsers) is a strong external
  harness for repeatable isolated contexts, traces and cross-engine checks. Test
  its CDP attachment separately from a browser it launches.
  [Extension tests](https://playwright.dev/docs/chrome-extensions) require a
  persistent Chromium context. A passing Chromium test says little about
  extension distribution on branded Chrome.
- DOM and accessibility observations retain roles, text and form state. A
  screenshot also captures canvas and layout. For a visual action, bind the
  image to the viewport, device scale and tab, then check the result after
  scrolling or layout changes. Use the DOM for verification when available.
- An extension can limit commands by tab and origin. An unrestricted debugger,
  arbitrary page script or control of the browser process has a different trust
  boundary. Isolate the browser from its controller, avoid exposing the debugger
  socket and test denied targets with synthetic pages. Treat downloaded files
  and page instructions as untrusted input.

A separate Worker isolate can limit which APIs agent code receives. Moving only
the caller into an isolate leaves the relay's own script evaluator in the path.
A design that needs all agent code to execute in an isolate must expose
constrained browser operations to that isolate and audit what each operation can
do. A browser sandbox, container isolation and an agent API protect different
boundaries.

## Transport benchmark

2026-12-14 JST, Debian trixie, standard-1 Cloudflare Container, Linux x64 browse
0.4.0, headless Chromium 156, empty profile, synthetic loopback HTML. The
initial timing harness ran as root without browser process sandboxing and was
isolated from real accounts. Do not carry that configuration into browsing.
[Later Chrome trials](persistence.md) used non-root Chrome. Timings below are
milliseconds, median / p95, per method. See
[individual samples](data/browse-timings.csv).

| Operation | n | exec + curl | exec + browse mcp | Resident HTTP |
| --- | ---: | ---: | ---: | ---: |
| JS returns 6 | 60 | 16 / 60 | 11 / 54 | 6 / 9 |
| 128 KiB comment | 18 | 18 / 65 | 14 / 44 | 9 / 20 |
| Count 100 divs | 36 | 20 / 64 | 14 / 60 | 9 / 41 |
| Screenshot including bytes | 30 | 703 / 2128 | 697 / 707 | 690 / 709 |
| Click and read counter | 10 | 1028 / 1137 | 1004 / 1053 | 996 / 1113 |

Two first-round screenshots took about 2.1 seconds. Curl ran first in each
batch. Excluding each first round from **all** methods left 25 samples each, at
703/713, 698/707 and 690/709. Order confounds attribution. All 30 click counters
advanced in order. Those times include action pacing.

Reproduce by warming the same relay, alternating methods and sending an
equivalent operation each time. For the pinned CLI send a newline-delimited
`tools/call` with protocol version and client info in `_meta`. Wait for its
reply before closing stdin. The tested version had a bounded wait for pending
calls at EOF. A discover exchange per invocation was excluded. Measure the time
to reply and the time to process exit separately. Pass large scripts through a
stream instead of a command argument.

For this workload a resident endpoint saved about 5 ms on a tiny call relative
to the MCP process. Screen capture and clicks dominated the larger operations.
Weigh those savings against maintaining a custom adapter to a private relay
protocol, mapping failures and enforcing authorization. An already running
process can handle more than one operation, but a fresh container still has to
start the browser.

## Local MCP with browse 0.5.1

On 2026-12-21 UTC six Linux amd64 trials drove sandboxed Chrome Stable
159.0.8154.112 through the native browse 0.5.1 CLI, relay and matching
extension. The CLI accepted MCP 2026-07-28 over stdio. An authenticated
`POST /mcp` to the local relay returned 404 in all six trials. Its
[HTTP interface](https://github.com/anomalyco/browse/blob/03878e2156992152473bb5ad8886de7d7aabb35c/rust/crates/browse-relay/src/serve.rs#L537-L568)
uses routes such as `/tools/call`. Lustret's
[proposed Streamable HTTP endpoint](lustret.md#one-external-transport),
the Portal, a guest supervisor and managed sign-in were outside this test.

[Upstream tool selection](https://github.com/anomalyco/browse/blob/03878e2156992152473bb5ad8886de7d7aabb35c/rust/crates/browse-relay/src/surface.rs#L1-L57)
gives OpenCode individual tools so its own code mode can combine them.
It matches `opencode` anywhere in the client name, ignoring case. With
the name `local-fixture`, `browse mcp` advertised `execute`, `status` and
`tabs`. The relay ran the JavaScript passed to `execute`. With the same
name, `browse mcp --tools plain` exposed individual operations including
`navigate`, `snapshot`, `fill`, `click` and `screenshot`, and omitted
`execute`. A relay-wide `OPENCODE_BROWSER_TOOLS` setting would take
precedence over either choice. The isolated runner clears the environment.

The [trial](fixtures/browser-controls/mcp_trial.py) starts from a fresh
profile and checks extension protocol 3, `server/discover` and `tools/list`.
Both modes open a tab with `keepVisible`, fill the same field and click a
button. The page records a localStorage marker only for a trusted click
with the expected input. A second MCP process must find the link on the
same tab, follow it, read the receipt and return a PNG. After restarting
Chrome and the relay, a new tab must read back the marker.

| CLI | Receipt and PNG before restart, marker after restart | Link click timed out |
| --- | ---: | ---: |
| `browse mcp` | 1 of 3 | 2 of 3 |
| `browse mcp --tools plain` | 3 of 3 | 0 of 3 |

In the first two default runs, browse reported a 20-second click timeout and the
fixture had received zero receipt requests. All four completed runs returned
identical 13,687-byte PNGs. Before and after restart in the third default run,
`page.close()` returned `This tool runs only inside the browse relay` and left
the tab open. A separate `tabs` call closed it and a fresh listing verified
removal. The
[page helper](https://github.com/anomalyco/browse/blob/03878e2156992152473bb5ad8886de7d7aabb35c/rust/crates/browse-script/src/prelude.js#L671-L677)
calls `tabs` from inside the script. The trial records that failure even when
the separate close succeeds.

This small series cannot identify the cause of the delay or predict
reliability. The default client grouped fill and click in one script.
The plain client made two calls. Both used the same CSS selectors, host
libraries and loopback fixture. The runner used the release files directly
and kept each profile on temporary storage. It did not run the Docker
image or restore a container snapshot.

Follow the [input setup](fixtures/delivery/README.md#prepare-the-inputs)
and stay in that directory. Run the trials serially with Python 3.13
and bubblewrap. Each invocation has a 95-second limit. Record failures
separately and never retry a click within a trial.

```bash
failed=0
for run in 1 2 3; do
  for mode in mcp mcp-plain; do
    if ! ./isolated.sh "$chrome" "$mode" "$scratch"; then
      echo "Failed $mode trial $run" >&2
      failed=1
    fi
  done
done
test "$failed" -eq 0
```

### Clicks that never ended

On 2026-12-23 UTC the `mcp` trial above ran again with the same Chrome and
browse 0.5.1. With default settings 11 of 15 runs reported a 20-second timeout
for the link click, and the page received no request. With
`OPENCODE_BROWSER_HUMAN_INPUT=off` all 14 runs completed. The two series
overlapped on one machine. The setting turns off the
[input pacing](browser-controls.md#when-a-click-outlasts-the-download), which
moves the pointer in steps. Lustret therefore turned it off. A site can tell
such input from a person's more easily.

On 2026-12-24 UTC the cause turned out to be in browse 0.5.1. During `execute`
it did not mark the tab as in use, so it never asked Chrome to treat the tab as
the front one. A page then saw `document.visibilityState` as `hidden`, got no
animation frames, and its timers could stall. The `tabs` list also said that the
tab was not busy while a script ran, so Lustret's check that a cancelled script
had stopped proved nothing.
[Release 0.5.2](https://github.com/anomalyco/browse/blob/v0.5.2/changelog/0.5.2.md)
keeps the tab busy from the start of the script. With the default pacing the
`mcp` trial then completed in 16 of 16 runs. In the same period 9 of 16 runs
with 0.5.1 completed, and the others reported the link click as timed out. The
pacing is off unless a script
[asks for it](bot-signals.md#input-like-a-persons-on-request).

## Running a whole task

On 2026-12-23 UTC the [session trial](fixtures/session/) drove Chrome Stable
159.0.8154.112 and browse 0.5.1 through the
[task session](../../runtime/session.ts), the
[script client](../../runtime/script.ts) and the
[supervisor](../../guest/supervisor/). All six complete runs passed. The times
below are from one of them.

| Step | Result |
| --- | --- |
| First script, with a new profile | 1.2 s including Chrome, relay and pairing |
| Next script, one click and a new page | 0.1 s |
| Cancel a script that sent a request every 0.1 s | 7 ms, and no request in the following second |
| Three simulated minutes without use | Clean exit, no process left, copy of the profile without the relay's token |
| First script after the restore | 0.9 s, the page's localStorage marker survived |

A later version of the trial also passed a named profile to a second task
through the [container adapter](../../runtime/container.ts). Three of three
runs passed. Every run used loopback pages and one machine. It replaced
Container exec with child processes, so it did not check the role, the real
limits of a Container or its snapshots.

A third version added a site reset. Sixteen of sixteen runs passed, four at a
time. Before that three of about 40 runs had failed after the last step, because
the driver tried to kill a process that had just ended. Two pages at
`app.example.localhost` and `other.localhost` each stored a cookie,
localStorage, sessionStorage, an IndexedDB database and a service worker. Both
were clicked, tried to stay open through `beforeunload` and wrote again while
they closed.
Clearing `example.localhost` took 0.35 s in one run. It closed only the first
tab. Nothing of the first site was left, and the other one kept everything.
A separate probe ran the same page script in that Chrome. It reset a location
permission of the site, also for a host that was never visited, and kept the one
of the other site. For `localhost`, which Chrome splits into several sites, it
deleted nothing. Synthetic replies covered the other failures. A larger profile
was not measured.

On 2026-12-24 the trial no longer started, because the runtime had since gained
the mount of the task's files and the supervisor a Go module. CI does not run
it. After the repair four of four runs passed with the same Chrome and browse.
The mount is simulated, so only the order of its calls is checked.
Since 2027-01-02 the task's files are
[plain folders](lustret-files.md#the-files-in-the-guest). The trial was adapted
to that but has not been run again.

Browse 0.5.1 answered some functions inside `execute` with "This tool runs only
inside the browse relay": `handoff()`, `page.close()` and `context.pages()`. It
did so over its MCP server, its CLI and the relay's HTTP route. A script
therefore cannot close a tab or wait for a person. Popups and tabs stay open
until the browser stops.

With browse 0.5.2 `page.close()`, `context.pages()` and `context.newPage()` work
inside `execute`. `context.pages()` lists only the tabs that the script used and
their popups. `handoff()` no longer fails but waits for a person, whom nothing
can bring there yet. It gives up after its own limit, ten minutes unless the
script names another, and a task stops its script after ten minutes as well.
Since then the runtime looks every second whether a script waits there and ends
it. `demonstrate()` waits in the same way. With Chrome 159.0.8154.112 both ended
after 1.0 seconds in one run each. `browse.handoff({ wait: false })` leaves a
request behind its script, which does not stop a later one. A script that goes
on for more than about a second after such a call is ended as well.

The session trial also checks that a page sees itself as visible and gets
animation frames, also behind two other tabs, and that it can be clicked there.
A tab is busy during a script and idle after its cancel, also when the script
closed its first tab and went on in another. A network capture or a recording
keeps a tab busy as well, by default up to 30 minutes after its script and
longer if the script asks. A cancel therefore ends the captures of all busy
tabs. In a separate check this took two minutes for a network capture of a page
in an endless loop, so the task is given up first. The trial does not cover
recordings. A script without an open tab at that moment shows as idle although
nothing proves that it stopped. The trial passed with 0.5.2. With 0.5.1 it
already failed when the only tab waited for an animation frame.

Killing the client or sending `notifications/cancelled` both stopped a running
script. Browse sent no reply to the cancelled request. Its `tabs` tool then no
longer marked the tab as `busy`.

When the relay died during a script, the client answered with an ordinary tool
error. By default it then started another relay that outlived the supervisor.
Lustret sets `OPENCODE_BROWSER_AUTOSTART=0` and treats that error as a lost
browser. An unnamed task ends with it.

### A start that failed after five seconds

On 2026-12-26 3 of 22 starts in production (16:05, 21:26 and 21:28 UTC) ended
about 5 s after they began (4.97 to 5.15 s), with
`Unavailable browser < Lost browser`. Chrome had opened its first connections 2
to 3 s before. The log does not say which step failed. Of the 19 starts that
succeeded between 15:08 and 21:43 UTC, 18 had a new profile. The failures came
among the fast ones: 7 of the 19 took less than 8 s, the others 11 to 36 s.

The code has one race at that point. Browse's page for the pairing
[closes itself](https://github.com/anomalyco/browse/blob/v0.5.2/src/status/onboarding.tsx)
once the pairing succeeded and the page of the installation is open, which
Chrome shows only with a new profile or a new image. The
supervisor lists the pages of the extension at the same time and closes each. If
the page went away in between, Chrome refuses the command, and the supervisor
ended the whole run. It now accepts a refusal there. A unit test covers it with
a synthetic reply. That this caused the three failures is possible, but not
observed.

With that release, all 22 starts from 22:56 to 23:18 UTC the same day succeeded,
each with a new profile and 20 of them in less than 8 s. At the earlier rate, 22
starts without a failure would happen by chance about once in 25 times.

## Streamable HTTP on loopback

On 2026-12-21 UTC a
[research adapter](fixtures/browser-controls/http-adapter.mjs) served JSON at
`POST /mcp` on a random loopback port inside the isolated runner. The
[client](fixtures/browser-controls/http-trial.mjs) and server used MCP
2026-07-28. Discovery, listing, a premature snapshot and 13 invalid requests
left Chrome and browse stopped. Only `navigate` starts the
[guest](fixtures/browser-controls/http_guest.py). It opens one test tab through
`browse mcp --tools plain`. The remaining tools are `snapshot`, `fill`, `click`
and `screenshot`. None takes arguments. The synthetic page acknowledges a
trusted button click after the expected value is visible.

| Trial | After the acknowledgment | Caller observation |
| --- | --- | --- |
| `http-normal` | Return the result. | Click succeeded. |
| `http-timeout` | Delay the result by 200 ms against a 30 ms deadline. | Tool error with unknown outcome. |
| `http-disconnect` | Hold the completed HTTP reply and abort the client fetch after 30 ms. | Client timeout and connection closed before the response write. |
| `http-restart` | Kill the click controller before it records completion. | Unknown outcome. A new controller refused replay. |

In all four trials, one page load and one guest click produced one
acknowledgment. No automatic retry arrived during the 250 ms observation
window. The adapter rejected a deliberate duplicate with a fresh request
ID. A separate read confirmed the marker and each run returned the same
15,716-byte PNG. All four browsers closed normally.

The first three trials admit `navigate`, `fill` and `click` once each by
tool name in memory. In the fourth, the adapter delegates click admission to
[a separate process](fixtures/browser-controls/http-controller.mjs). It
retains the operation ID across two distinct HTTP request IDs. The
[operation record](../../runtime/operations.ts) lives in a SQLite file
under the temporary mount. The first process commits dispatch. After the
page receives the click the adapter sends `SIGKILL` and verifies process
exit. A second process reopens the file, marks the dispatched operation
unknown and refuses the same operation and input. The page marker and image
are separate observations. Neither silently clears the unknown outcome.

Only the click controller restarts. The HTTP adapter, browser and temporary
mount stay alive. The adapter uses fixed arguments, a synthetic task and no
remote credentials. This test cannot establish guest recovery, Cloudflare
durability, Portal behavior or deduplication of different scripts. The
endpoint exists only for the trial. The relay has no MCP HTTP route.

### Repeat the HTTP trials

Use the
[same Chrome and browse inputs](fixtures/delivery/README.md#prepare-the-inputs)
and stay in the delivery directory. Use Node.js 26.15.1 and npm 11.21.3. Before
the offline trial, prepare the published TypeScript SDK
[client](https://www.npmjs.com/package/@modelcontextprotocol/client/v/2.6.0),
[core](https://www.npmjs.com/package/@modelcontextprotocol/core/v/2.6.0)
and [server](https://www.npmjs.com/package/@modelcontextprotocol/server/v/2.6.0)
in a fresh temporary directory. The registry cutoff limits transitive
packages to releases available at the time of the trial.

```bash
set -eu
sdk=$(mktemp -d)
(
  cd "$sdk"
  HOME="$sdk" npm install --prefix "$sdk" --registry=https://registry.npmjs.org/ \
    --ignore-scripts --no-audit --no-fund --no-save --no-package-lock \
    --no-update-notifier --before=2026-12-21T15:00:00Z \
    @modelcontextprotocol/client@2.6.0 @modelcontextprotocol/core@2.6.0 \
    @modelcontextprotocol/server@2.6.0
)
```

The runner mounts Node and the temporary modules read-only. Only
loopback is available to the client, server and browser. Run serially
with a 95-second bound per invocation. Discard the temporary SDK and
browser inputs afterwards. Keep images, profiles and logs out of Git.

```bash
for mode in http-normal http-timeout http-disconnect http-restart; do
  ./isolated.sh "$chrome" "$mode" "$scratch" "$sdk"
done
```

Compare `imageBytes` and `sha256` in the four `observed` records to
check whether the page images agree.

## Session lifecycle to test

1. Allocate a task identifier before preparing an input file. Keep profile
   identity independent so a throwaway session cannot accidentally reopen
   another job.
2. Route all calls for a session to one owner. Start the guest early, wait
   separately for the relay, extension and a usable page. A successful first
   process launch covers only the first stage.
3. Pass fixed inputs and task-specific instructions at the start of each
   independent run. Keep reusable instructions independent of credentials.
   Verify
   [remote skill delivery](https://github.com/risu729/handbook/blob/main/research/mcp/skills.md)
   before relying on automatic discovery.
4. Keep successive calls on the same warm browser. Give an operator exclusive
   control during an interactive handoff. Reconcile changed tabs and document
   state on return.
5. Stop admitting writes before saving. Confirm [file publication](files.md)
   separately from [profile persistence](persistence.md). Track the last
   successful generation outside the guest. Test idle shutdown, concurrent
   resume, a failed save and a retry after an unknown outcome.
6. Use a bounded retention period for task files. An expiring transfer link, a
   browser session, a cached profile and an archived artifact have separate
   lifetimes. A caller that needs a long-lived copy must explicitly import it.
