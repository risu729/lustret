# Where browser automation runs

Reviewed 2026-12-13 to 2026-12-16 JST. These are candidate designs and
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
