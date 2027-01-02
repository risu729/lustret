# Browser engineering records

Start with the [design and outstanding acceptance checks](lustret.md).
Dates identify the environment that produced each result. Some controls
intentionally measure alternatives the project did not adopt.

## Experiments by question

| Question | Sources |
| --- | --- |
| How does a task reach Chrome and stop an operation? | [Browser transport, execution and lifetime](runtime.md), [additional timing and cancellation controls](controls.md) |
| Can a profile be reopened after the guest stops? | [Startup, shutdown and sandbox](persistence.md), [snapshots, archives and chain behavior](storage.md) |
| Could the owner act in a running task? | [Screencast, remote desktops and control](takeover.md) |
| Can several tasks use one profile? | [Sharing, copying and waiting](concurrent-tasks.md) |
| Can a profile survive an image update? | [Chrome versions and moving a profile](profile-updates.md) |
| How much state does a site reset clear? | [Initial cookie and Blob checks](local-controls.md), [storage, downloads, clicks and routing](browser-controls.md) |
| What can cross the guest boundary? | [Transfers and egress](lustret-files.md), [network placement and interception](network.md) |
| Why do sites take Lustret for a bot? | [Signals, flags, input and public checks](bot-signals.md) |
| When is an uploaded object usable? | [FUSE and multipart publication](files.md), [HTTP 100 Continue](expect-continue.md) |
| How does sign-in follow a new release or a changed vault? | [Managed Pateat](lustret-pateat.md), [distribution, extension identity and catalog cost](delivery-controls.md) |

See the [datasets](data/) and [reproduction instructions](fixtures/). The
original
[browser studies](https://github.com/risu729/handbook/tree/edf0cf6a5774087fa9f9d833740f382be8571d16/research/browser)
moved here with their experiments.
[Cross-project MCP research](https://github.com/risu729/handbook/tree/main/research/mcp)
remains in the handbook.

[Lustret](../../)
