# Handing a running task to its owner

A task stops today when a person must act. This record evaluates for
[issue 11](https://github.com/risu729/lustret/issues/11) whether the owner could
act in the same page and give it back. The owner decided on 2026-12-24 to build
it. So far only the [guest's side](../../guest/README.md) exists. No owner can
reach it yet.
A public entry point, a permission or a paid resource needs its own decision.

## Ways to show and control the page

| | Chrome's screencast | noVNC | Selkies |
| --- | --- | --- | --- |
| What it sends | JPEG or PNG frames of one tab, input as DevTools commands | The whole screen by VNC | The whole desktop as video, or one application |
| Changes to the guest | No new package. The supervisor must read events beside replies and pass frames and input through a second `exec`, which is new code for a process that today passes on no browser message | An X server, a VNC server, a bridge to WebSocket and Chrome with a window | A display server, an encoder, its own server and Chrome with a window |
| Added packages, without the client | None | TigerVNC with websockify 62 packages, 129 MiB | Not measured |
| Way through a Container | The streams of `exec`, no open port | A port, through the object of the task | WebSocket by default. [WebRTC needs UDP, one TCP port or a relay](https://docs.linuxserver.io/selkies/user-guide/webrtc/) |
| Japanese input | The owner's own input method. The finished text arrives | Key codes only. Its [keyboard code](https://github.com/novnc/noVNC/blob/v1.7.0/core/input/keyboard.js) handles no composition. An input method in the guest, IBus with Mozc, adds 43 packages, 222 MiB | [Input methods are supported](https://docs.linuxserver.io/selkies/user-guide/web-client/) |
| Phones | Touch arrives. The owner's page needs its own keyboard and zoom | [Touch gestures stand for mouse actions](https://github.com/novnc/noVNC) | Touch, trackpad mode and a keyboard button |
| What the owner can reach | Only the commands that Lustret passes on | Chrome with its settings, tabs and extensions, unless policies limit it | The same |
| What the owner cannot see | The address and the certificate, other tabs, open lists of `select`, date pickers, dialogs and file choosers. Each needs its own part in the owner's page | Nothing | Nothing |

Package sizes are the installed sizes in Debian trixie beyond Chrome and its
dependencies, computed from the package index on 2026-12-24. No remote desktop
was run. No way through a real Container was tried either. By the documentation
an object can stream
[the output of `exec`](https://developers.cloudflare.com/containers/api/durable-object-container/#exec)
and connect to
[a port](https://developers.cloudflare.com/containers/api/durable-object-container/#gettcpport).

## What was tested

On 2026-12-24 UTC the [takeover trial](fixtures/session/takeover.mjs) ran Chrome
Stable 159.0.8154.112 and browse 0.5.2 behind the
[task session](../../runtime/session.mjs). It played the owner through a
debugging port on loopback, which only the trial's build of the supervisor
opens. The Container is simulated by local processes. Three of three runs
passed. The page was 780 × 493 pixels at JPEG quality 60, on one local machine.

| Load of Chrome | Frames per second | KiB per second | Processor time |
| --- | ---: | ---: | ---: |
| Still page, watched | 2 | 10 | about 5 % of one core |
| Moving page, watched | 60 | about 330 | about 50 % of one core |
| Moving page, not watched | 0 | at most 2 | about 2 % of one core |

The first frame took about 10 ms. The times cover Chrome only, not the programs
that would pass the frames on. The guest's Container has
[half a CPU](https://developers.cloudflare.com/containers/platform/pricing/),
so a moving page could need all of it. Limit the frames per second there.

- **Takeover.** The owner saw the form that the agent had begun, typed 「山田」
  with a composition as an input method does, and sent the form by touch.
- **Disconnect.** Closing the connection changed nothing in the page. A new
  connection found the same document.
- **Return.** The agent's next script used the same tab handle and the same
  document. The site received one order, the owner's.
- **Repeating.** Another script with the ID of a cancelled one was refused as
  `stale_operation`. By the [ledger](../../runtime/operations.mjs) the same
  script gets the recorded outcome. Neither runs twice.
- **New tabs.** The owner clicked a link that opens a tab. The owner's
  connection showed nothing of it, and the agent's next reply listed it.
- **Two controllers.** A script of the agent also ran while the owner was
  connected. Nothing in the browser prevents this.
- **Cancellation.** Cancelling a script of the agent ended it with the outcome
  `unknown`. The owner stayed connected and the text in the form was kept.
- **Idle stop.** The session closed the browser after three minutes without a
  script, although the owner was connected. The connection ended and the old tab
  handle was refused.
- **Lists.** The open list of a `select` element was not visible in a frame that
  was looked at. Keys still chose another entry. A separate check, which is not
  in the repository, received an event for a JavaScript dialog and answered it.

The [supervisor's view](../../guest/supervisor/view.go) was then built and
[tried](fixtures/session/view.mjs) in the same way, without a debugging port and
with its limit of ten frames per second. Mouse, text, a composition and keys
reached an input in a frame of another site. The owner answered a dialog and
changed to a tab that the site had opened. The first frame came 55 ms after the
request for the view. A moving page sent 8 frames and 67 KiB per second. The
agent then went on, and the idle stop saved the profile.

Neither trial covers a real network, phone or login page. A site may tell this
input from a person's.

`handoff()` of browse 0.5.2 does not solve this. It keeps a script waiting while
its own extension shows a card in a visible browser. Nobody sees that card in
the guest, so the runtime ends such a script within about a second and sets
`personNeeded`. A takeover can start from there.

## What the owner types stays with the agent

After the return, the agent can read every field of the page. A script that it
ran before the takeover can also leave a listener in the page and collect a
password while it is typed. The trial did both. Files that the owner downloads
appear among the files of the task. Refusing `execute` during the takeover does
not change this. Loading the page again before the takeover removes listeners
but also what the agent had filled in, and the site itself can keep data for
later.

So a takeover suits a confirmation, a choice or a CAPTCHA. Do not offer it for
passwords, codes or card numbers, and say so to the owner. If they are needed,
the task must end after the takeover instead of going back to the agent.

## Cost

By
[Cloudflare's prices](https://developers.cloudflare.com/containers/platform/pricing/)
on 2026-12-24, beyond the included usage, the Container costs about 0.04 US
dollars an hour while it waits and at most about 0.075 with its CPU in full use.
A moving page sends about 1.1 GiB an hour, for 0.03 to 0.06 dollars more. The
waiting time therefore matters more than the way of showing the page. A waiting
task also holds one of the owner's five browsers.

## Recommendation

Use Chrome's screencast if this is built. It needs no larger image, no open port
and no desktop, and Lustret decides what the owner can do. Consider Selkies only
if sites need more than Lustret can show around one tab.

The runtime must own the change of control:

1. A script ends first. Its operation keeps its outcome, also an unknown one.
   End all network captures and recordings too, since they outlive their script
   and can read what the owner sends. The task then changes to a state in which
   only the owner acts.
2. In that state `execute` and `clear_site_data` are refused before they reach
   the browser, with their own reason. `status` says that the owner has control.
   `close_session` still ends the task.
3. The owner opens the page with a fresh login and for one task. A new
   connection replaces the earlier one. Its link holds no key. Frames and input
   are neither logged nor stored.
4. The owner's page always shows the origin of the tab, as the browser reports
   it and not the page. The agent chose this page and may have been misled, so
   the owner must be able to recognize a false site.
5. The supervisor passes on a fixed set of commands: frames, mouse, touch, keys,
   text, dialogs, and going back or reloading. It never passes on DevTools
   commands. The owner sees when the site opens another tab and can change to
   it.
6. The state has its own time limit. A disconnect does not end it at once,
   because phones lose connections. At the limit the page closes as in an idle
   stop. A deployment can end the task at any time, as today.
7. The owner gives control back, declines or ends the task. The agent already
   holds the next operation ID, so the ledger must replace it on return. The
   agent then has to read the page before it acts. Nothing is repeated by
   itself.

## Open questions for the owner

- Is there a need beyond [managed Pateat](lustret-pateat.md), which is planned
  to handle sign-in, passkeys and codes by itself?
- May the agent go on after the owner typed something into the page?
- The page would be the first one that shows live browser content. Where may it
  be served, and behind which login?
- How long may a task wait for its owner? The Container runs and costs money
  during that time.
