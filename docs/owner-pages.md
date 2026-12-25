# The owner's pages

The list of profiles (`/`) and the page of one browser (`/task/<id>`,
`/profile/<name>`) are one application that runs in the owner's browser. Its
source is in [mcp/page](../mcp/page/), and what the pages do is described in
[Handing a running task to its owner](research/takeover.md). The owner chose
the parts below on 2026-12-25. Until then the pages were plain scripts without a
build.

| Part                     | Used for                                               |
| ------------------------ | ------------------------------------------------------ |
| React and TypeScript     | The two pages                                          |
| TanStack Router          | Going from one page to another without loading         |
| shadcn/ui on Base UI     | Buttons, cards and the chart, copied into the source   |
| Tailwind CSS, Lucide     | Styles and icons                                       |
| Recharts                 | The chart of the statistics, in a file loaded with it  |
| Static assets, no server | The files. The Worker checks the login of each request |

## Why

- **An application instead of documents.** Every page starts with a connection
  that tells which tasks run. Measured from Japan on 2026-12-25, a new WebSocket
  had its first message after 1.1 to 1.4 seconds, and the page of a profile
  needed two of them, one after the other. Now the connection to the list stays
  open while the owner goes from page to page. The page of a browser therefore
  knows its task at once and loads the screen before the task has told its
  state. The document asks for the first list itself, over the connection that
  it came with. A request over such a connection took 0.3 seconds.
- **React.** The page of a browser has many states, and the statistics are meant
  to grow. With React the look of a page follows from its state instead of from
  changes to single elements. Recharts and shadcn/ui's chart exist only for
  React. Pateat's owner pages use React, Base UI and Recharts as well, so both
  repositories have the same parts to maintain.
- **TanStack Router.** The compiler checks the addresses and their parameters in
  links.
- **shadcn/ui.** Its components are source files here and not a package, so an
  update never changes the pages by itself.
- **No rendering on a server.** Everything on the pages comes over a WebSocket
  and changes all the time. A rendered page would be out of date at once, and
  the Worker would have to ask the runtime before it could answer.

## What to keep

- The connection to a task, the frames of the screen and the place of the panel
  are plain TypeScript ([stage.ts](../mcp/page/stage.ts),
  [screen.ts](../mcp/page/screen.ts), [panel.ts](../mcp/page/panel.ts)). React
  only draws what they say. A frame loses its connection when it moves in the
  document, so React never renders one.
- The policy of the page allows no inline style sheet or script. Set a changing
  style through a property of an element, as shadcn/ui's chart does here.
- The build makes files with a digest in their names, and browsers keep them for
  a year. The page itself is never stored.
- An open page keeps its script across releases, until its login ends or the
  owner reloads it. So the runtime has to understand the messages of the release
  before, and the page has to work without a field that it does not know.
- What an agent or a site wrote is only shown as text.

On 2026-12-25 the script had 355 kB (111 kB compressed) and the chart another
397 kB (118 kB). Both are loaded once after a release that changes them.
