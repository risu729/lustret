# Handing a running task to its owner

A task stops today when a person must act. This record evaluates for
[issue 11](https://github.com/risu729/lustret/issues/11) whether the owner could
act in the same page and give it back. The owner decided on 2026-12-24 to build
it, and it works as described [below](#how-a-takeover-works). It first used
Chrome's screencast. On 2026-12-25 the owner used that on Cloudflare and then
decided to replace it with [Selkies](#the-whole-screen-with-selkies).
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

On 2026-12-24 UTC the
[takeover trial](https://github.com/risu729/lustret/blob/cbb3922e9587ec4256a2f977a5750d80e906bd73/docs/research/fixtures/session/takeover.mjs)
ran Chrome Stable 159.0.8154.112 and browse 0.5.2 behind the
[task session](../../runtime/session.ts). It played the owner through a
debugging port on loopback, which only the trial's build of the supervisor
opens. The Container is simulated by local processes. Three of three runs
passed. The page was 780 × 493 pixels at JPEG quality 60, on one local machine.

| Load of Chrome | Frames per second | KiB per second | Processor time |
| --- | ---: | ---: | ---: |
| Still page, watched | 2 | 10 | about 5 % of one core |
| Moving page, watched | 60 | about 330 | about 50 % of one core |
| Moving page, not watched | 0 | at most 2 | about 2 % of one core |

The first frame took about 10 ms. The times cover Chrome only, not the programs
that would pass the frames on. The guest's Container then had
[half a CPU](https://developers.cloudflare.com/containers/platform/pricing/),
so a moving page could need all of it. Limit the frames per second there.

- **Takeover.** The owner saw the form that the agent had begun, typed 「山田」
  with a composition as an input method does, and sent the form by touch.
- **Disconnect.** Closing the connection changed nothing in the page. A new
  connection found the same document.
- **Return.** The agent's next script used the same tab handle and the same
  document. The site received one order, the owner's.
- **Repeating.** Another script with the ID of a cancelled one was refused as
  `stale_operation`. By the [ledger](../../runtime/operations.ts) the same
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

The
[supervisor's view](https://github.com/risu729/lustret/blob/cbb3922e9587ec4256a2f977a5750d80e906bd73/guest/supervisor/view.go)
was then built and
[tried](https://github.com/risu729/lustret/blob/cbb3922e9587ec4256a2f977a5750d80e906bd73/docs/research/fixtures/session/view.mjs)
in the same way, without a debugging port and with its limit of ten frames per
second. Mouse, text, a composition and keys reached an input in a frame of
another site. The owner answered a dialog and changed to a tab that the site had
opened. The first frame came about 70 ms after the request for the view. A
moving page sent 8 frames and 64 KiB per second. The agent then went on, and the
idle stop saved the profile. The owner also came back to a stopped browser and
opened the page again. This view and both trials were removed after the change
to Selkies.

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
or puts into `/files/out` itself appear among the files of the task, and scripts
can read a file that the owner chose for a page. Refusing `execute` during the
takeover does not change this. Loading the page again before the takeover
removes listeners but also what the agent had filled in, and the site itself can
keep data for later.

So a takeover suits a confirmation, a choice or a CAPTCHA. Do not offer it for
passwords, codes or card numbers. The page of the owner says that the agent can
read what stays in the browser, from the moment the owner has typed something or
sent a file.

## Cost

By
[Cloudflare's prices](https://developers.cloudflare.com/containers/platform/pricing/)
on 2026-12-24, beyond the included usage, the Container costs about 0.04 US
dollars an hour while it waits and at most about 0.075 with its CPU in full use.
Since 2026-12-27 it has [two CPUs](lustret.md#load-and-cost-checks), and with
the 4 GiB of memory chosen on 2026-12-31 it costs 0.040 to 0.184 dollars. A
moving page sends about 1.1 GiB an hour, for 0.03 to 0.06 dollars more. The
waiting time therefore matters more than the way of showing the page. A waiting
task also holds one of the owner's five browsers.

## Recommendation of 2026-12-24

The owner has decided otherwise since then, see
[below](#the-whole-screen-with-selkies).

Use Chrome's screencast. It needs no larger image, no open port and no desktop,
and Lustret decides what the owner can do. Consider Selkies only if sites need
more than Lustret can show around one tab.

Since 2026-12-25 Chrome is no longer headless, and its window is on a virtual
screen. The frames of the screencast were then up to 1919 × 992 pixels. Chrome
and the screen limited to half a CPU sent 7 frames per second of a scrolling
page of text and about 5 MiB per second, against 15 frames and 2 MiB for a
headless window of 780 pixels. That page is an extreme case. Of a still page a
screenshot took 0.3 to 0.4 seconds instead of 0.1. Both together used about 560
MiB instead of 390. These are single local runs.

## How a takeover works

The [runtime](../../runtime/takeover.ts) owns the change of control. The
[tests of the session](../../runtime/session.test.ts) cover these steps.

The owner can open the page of a task at any time and
[watch](#watching-the-browser). The owner acts only after pressing "Take over".
It works while no script of the agent runs, also if the agent did not ask for a
person. The owner decided this on 2026-12-25. A running script has to end first.

1. A script asks for a person and ends. The task keeps the script's message and
   the address of its page without the query and the fragment, until its records
   are deleted. The browser then stays for ten minutes without use instead of
   three. After that it saves the profile and stops as usual, so a waiting task
   costs nothing.
2. Every reply of a task that needs a person contains the link to the
   [page](../../mcp/page/stage.ts) of the task, `/task/` and the task ID on the
   host of the MCP endpoint. The same login of the owner protects both, which
   the owner chose on 2026-12-24, and the link holds no key. Opening the page
   alone changes nothing. A request of the agent appears at once on every open
   page of the task. A takeover is an operation of its own and uses the next
   operation ID, so no script can run beside it.
3. A stopped browser starts again from its saved profile, for 24 hours after its
   last operation and also [without a request](#going-on-after-a-stop). Its tabs
   are gone, and the owner can open the kept address again. What was filled in
   is lost, and so are logins that last only until the browser closes. If
   another task has the profile, the page says when it may be free.
4. All network captures and recordings of earlier scripts end first. They could
   read what the owner sends.
5. Meanwhile `execute`, `clear_site_data` and `cancel` are refused with
   `owner_in_control`. `status` shows a running operation, and `close_session`
   still ends the task.
6. The owner sees and uses the whole screen of the browser through
   [Selkies](#the-whole-screen-with-selkies). Nothing of this is logged or
   stored. Only one page acts at a time. Another page of the same task can take
   that over with "Take over", and the first one then only watches. The
   page that acts gets a random ID. With it the page goes on by itself after a
   lost connection, unless another one acts by then.
7. "Give back" is the only way to end a takeover, and it always leaves the task
   to the agent. The owner decided this on 2026-12-25 instead of choosing each
   time whether the task ends. The agent then gets a new operation ID from
   `status` and has to read the page before it acts. If it does not go on within
   three minutes, the browser saves the profile and stops, because it must not
   wait for long. "Stop now" does that at once. The task stays either way, and
   its next script starts a browser again. If the owner has done nothing before
   "Stop now" or "Stop" in the list, the request stays too. Every page of the
   task offers "Stop now" until the agent or the owner acts again. Selkies
   starts anew right after "Give back", and the page shows a copy of the last
   picture until then.
8. A takeover ends in the same way after ten minutes without input or a file
   being sent, five minutes without a connection or one hour. If the owner has
   done nothing in the page, the last operation asks for a person again if it
   did before. So it does if the owner gives the browser back before it is
   ready, and then Selkies does not start again either. These limits are
   proposals.

A lost connection leaves the browser as it is. If Selkies does not start, or
ends more than four times, the browser goes back to the agent too. A lost
browser or a deployment ends the task, as during a script.

It starts with the tab in which the agent asked. Before the start the page asks
the owner to check the address, because the agent wrote the request. The
WebSocket needs the exact origin of the page, because a browser sends the login
with a connection from any site. It ends with the login. The page has run in
Chromium at the size of a desktop and a phone, but not on a real phone or in
Safari.

### Going on after a stop

Until 2026-12-28 the list lost a task as soon as its browser had stopped, unless
the agent had asked for a person with `handoff()`. The page of its profile then
had no button either. On that day the owner came back to two browsers that had
stopped after ten minutes and found no way to go on, although both could still
start. Only the link with the ID of the task would have worked.

Now the list and the page of the profile keep such a task as "Stopped" until it
ends, 24 hours after its last operation, and "Take over" starts its browser.
When a browser stops, the task also keeps the address of the site that a script
used last, as in step 1 without the query and the fragment. The page names its
host, and the owner can open it again after the start. The next script of the
agent or deletion of site data removes that address, and otherwise it goes with
the task's records, two days after the stop. The page that the agent named in a
request comes first. Browse does not tell which tab is in front and may not list
one that the owner opened, so after a takeover it can be another page than the
owner saw last. The list still names no site.

### Watching the browser

The owner's page shows the browser whenever it runs, also while a script of the
agent does. Watching keeps no browser running: without use it still stops after
three minutes, or ten after a request.

The agent can ask for up to 30 minutes with `keepOpenMinutes`, and the page did
not show that. On 2026-12-28 the owner saw a browser that waited for a person
run for half an hour and could not tell why. Since then the list and the panel
say when a browser that waits will stop, such as "stops at 21:05". They say
nothing while a script, the owner or a login of Pateat uses it, because nobody
knows the time then.

The owner sees the whole window, but browse opens tabs in the background. So the
[script client](../../runtime/script.ts) puts the tab of a script in front
before it runs and looks once a second which tab it uses. A tab that the script
opens comes to the front as well. When the script goes back to its first tab,
the other one stays in front until the script ends, because browse runs nothing
else in that first tab before then. We checked this with a picture of the screen
in the [local trial](fixtures/session/README.md) on 2026-12-25.

The page of a named profile, `/profile/` and its ID, stays open across tasks. It
shows the task that runs with this profile, the last one that asked for a
person, or the last one that has stopped and can go on. The page of one task
goes on to the next task of its profile once its own has ended. The
[object of all browsers](../../runtime/browsers.ts) keeps the
[list](#the-list-of-profiles) of all tasks. Each task tells it only its profile,
whether its browser runs, since when a script, the owner or nobody acts or a
person is needed, and when that ends by itself. Every open page gets each change
over a WebSocket that
[hibernates](https://developers.cloudflare.com/durable-objects/best-practices/websockets/)
between changes. So a request appears at once also on a page that shows no task,
and the title of the page says so while another tab is in front.

Selkies has a second password for a connection that only watches, and gives its
input to nobody. The runtime uses it for every page that does not act. It also
passes on only the few types of messages that such a page needs for the picture.
In a local check Selkies used about 2 % of one core while a still page was
watched, and 0.4 % and about 44 MB without a page.

### The panel

Selkies fills the page. A small [panel](../../mcp/page/panel.ts) over it has the
state, the request and the buttons. The owner chose its design on 2026-12-25.
While the owner acts, only the request, a link to the list and "Give back" are
left, in 300 × 46 pixels. The panel can be dragged or moved with the arrow keys
and keeps its place in the browser of the owner. It never covers the handle of
Selkies at the left edge or the bottom right corner, where Selkies shows its
notices or, on a phone, the button for the keyboard.

### The list of profiles

`/` lists every profile and every task without one, with its state and since
when it is in that. A browser can be stopped there too, unless a script runs.
The list and every other page say when a task needs its owner. It names no site
and shows no request. A name can occur twice, so each row also has the first
eight characters of its ID, or of the task without a profile.

It also shows how many hours the browsers ran in the last 30 days, by day and by
profile, how often agents asked for a person and the owner took over, and how
long scripts ran on average. The object of all browsers counts this from the
release that added it on, and deletes a record after 31 days. The records hold
only times, numbers, the profile and the ID of the task. The page estimates the
price with 0.055 US dollars an hour: what a browser [costs](#cost) while it
waits, and the CPU that one used on average, about 740 vCPU-seconds an hour.
From 2026-12-27 to 2026-12-31 it had more memory and cost 0.09.

## The whole screen with Selkies

A screencast shows one tab and nothing around it. Every list, picker, dialog and
file chooser needed code of its own. Since 2026-12-25 Chrome has a window, so
[Selkies](https://github.com/selkies-project/selkies) can show all of that as it
is. The owner chose it on that day. It was first released beside the screencast,
which was removed once Selkies had worked on Cloudflare.

- **Start.** Selkies 2.3.1 is one program of 78 MB. It runs beside Chrome, as
  the same user, and shows the X server that Chrome already has. The screen
  keeps its 1920 × 1080 pixels.
- **Connection.** The page has Selkies' own page in a frame, below
  `/task/<id>/look/` to watch and `/task/<id>/act/<page ID>/` to act. Both
  Workers pass its WebSocket on to [port 8082](../../runtime/desk.ts) of the
  Container, for the same login and with the same end as the page's own
  connection.
- **Password.** Sites run in the same Container and could connect to the port.
  Selkies therefore asks for a random password. The runtime makes one to act and
  one to watch for each start of Selkies and tells them to nobody, not even the
  owner's page.
- **Files of the page.** Selkies' scripts act in the owner's browser on the host
  of the MCP endpoint, with the owner's login. Lustret does not trust the guest,
  so they do not come from there. The build takes them
  [out of the pinned program](../../mcp/desk-files.ts), and the Worker
  serves them as static assets, after its check of the login. Their path has the
  version of Selkies and not the task. So a browser loads their 2 MB once and
  keeps them. Until 2026-12-25 every opened task and every takeover loaded them
  again out of the guest.
- **Change of the frame.** A page that acts needs another connection than one
  that watches. Its frame [loads behind the other one](../../mcp/page/screen.ts)
  until Selkies has its first picture, for at most eight seconds. The last
  picture also stays while Selkies starts again after a takeover.
- **Input.** The runtime reads the type of each message from the page, so that
  the limits above still count input and the page still warns after typing. It
  keeps nothing of them.
- **Limits.** The owner decided on 2026-12-25 not to hide Chrome's settings,
  tabs or extensions, and to leave the clipboard on. The owner's clipboard
  reaches the guest when the page gets the focus. In a local check it was empty
  again after Selkies had ended. So the Selkies of a takeover ends before the
  agent goes on, and a new one starts for watching.
  Sound and printing are off for now.
- **Files.** Selkies takes over the file dialogs of Chrome through the
  [desktop portal](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.FileChooser.html)
  on a D-Bus session bus. A click on a file field asks the owner who acts for a
  file of their own computer or of the task. Without such a page, also while a
  script runs, Selkies cancels the dialog at once and the page gets a `cancel`
  event. Chrome looks for the portal only when it starts, so Selkies starts
  first, which took 0.1 seconds in a local container. If Selkies does not come
  back after a crash, Chrome opens a dialog of its own, which the owner can
  close but no script. The end of a takeover cancels the dialogs that are still
  open. Otherwise they and every later dialog of the page would wait for ever.
  After a crash of Selkies nothing cancels them.
  The panel "Files" of Selkies shows `/files/out`, where
  the downloads of the task are. The owner can take them from there or add
  files.
- **Requests for files.** The Worker passes on
  [seven kinds of requests](../../mcp/desk.ts) of a page that acts, with parts
  of up to 64 MiB, and sending needs the page's own origin. The guest could
  answer with a page that runs with the owner's login. So a file always arrives
  as a download in a sandbox and everything else as JSON.
- **Large files.** On 2026-12-25 a file of 100 MiB was not there eight minutes
  after the owner had sent it. Its first part of 64 MiB had taken 202 seconds.
  Selkies
  [slows an upload down](https://github.com/selkies-project/selkies/blob/2.3.1/crates/selkies/src/files/upload.rs)
  when the round trip to the page grows, to protect the picture, and through
  Cloudflare it always varies. It leaves an upload alone that comes through a
  proxy without a length, so the [runtime](../../runtime/desk.ts) passes on
  every file like that. A broken upload without a length ends like a complete
  one. So the [Worker](../../mcp/desk.ts) sends a small file as the only
  part of a larger one, with its size in a header, and Selkies refuses less.
- **Closing Chrome.** The owner can now close the last tab, and Chrome then
  ends. That counts as a lost browser: the task ends, and a named profile keeps
  its last copy, without the logins of this takeover.
- **End.** The agent goes on only once Selkies has ended, or at least nothing
  answers on its port any more. Otherwise the task ends.
- **Tab.** The script's tab comes to the front when it asks for a person.

Local runs on 2026-12-25, with JPEG, ten frames per second and half a CPU:

| | Selkies | Screencast |
| --- | --- | --- |
| Scrolling text, 1920 × 1080 | 10 frames and 1.8 MiB per second | 9 frames and 1.9 MiB per second |
| Still page | 49 KiB per second | 0 |
| Memory of the whole guest | 490 to 570 MiB | 670 MiB |

An open `select`, a confirmation, tabs and the address bar worked, and the
events in the page were trusted. 「山田太郎」 arrived through a composition. It
is typed again at each step of the composition, with Backspace in between. On
the emulated screen of a phone the picture is small, and Selkies shows a button
for the keyboard in the bottom right corner. Choosing a file for a page and
downloading one worked in Chromium. Date pickers, a real phone and Safari were
not tried.
[The image's test](../../runtime/built.ts) goes through the Worker to Selkies
in the image, compares its files with the record, types into a page, chooses a
file for one and reads it after the takeover.

## Open questions for the owner

- Is there a need beyond [managed Pateat](lustret-pateat.md), which is planned
  to handle sign-in, passkeys and codes by itself?
