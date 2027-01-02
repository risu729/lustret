# Logs

The Worker writes to
[Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/).
Cloudflare keeps the lines for seven days, and only the owner's account can read
them: in the dashboard under Observability, or with a query to the
[API](https://developers.cloudflare.com/api/resources/workers/subresources/observability/).
They were off until 2026-12-26, because requests for
[file links](research/lustret-files.md) would show up. On that day at 14:24 UTC
(23:24 JST) the owner decided that such links may stay in the logs.

## Finding what went wrong

Each line of Lustret is an object with a `message`, and most have the `task`. To
follow one task, filter by `task`. `$metadata.level = "error"` finds the
failures of all tasks. A refused call, a script that failed and a site that was
not reached are not among them.

| `message` | Other fields | Meaning |
| --- | --- | --- |
| `tool called` | `tool`, `ms`, `refused` | The task or the list of profiles answered. `refused` is the reason in [`refusals`](../mcp/tools.ts) |
| `tool failed` | `tool`, `ms`, `error` | It could not answer |
| `no answer yet`, `no answer` | `tool`, `error` | What the agent got instead of a reply |
| `arguments refused` | `tool`, `reason` | The agent's arguments did not fit |
| `browser started` | `kind`, `emptied`, `ms`, `early` | `kind` is `fresh` or `restore`, and `emptied`: the saved copy could not be used. `early`: it began before the first operation |
| `early browser not used`, `early browser given up` | | It ended before any operation came, or because another task needed it |
| `early browser not started`, `early browser ended by itself` | `error` | The first operation starts another one |
| `browser not started`, `operation lost` | `operation`, `kind`, `ms`, `error` | The task or its operation ended with it. Without `error`, an earlier line has the reason or the task was closed |
| `operation ended` | `operation`, `kind`, `ms`, `phase`, `failed`, `personNeeded` | `kind` is `execute`, `clear_site_data` or `takeover` |
| `operation given up` | `operation`, `kind`, `ms` | It did not end within its limit |
| `browser ended by itself` | | Chrome or its Container is gone |
| `browser left by an earlier instance` | | The Durable Object restarted, for example because of a release |
| `browser saved`, `browser not saved` | `ms`, `error` | The copy of the profile after the last use |
| `browser not stopped` | `error` | Its end is not confirmed, or its slot not given back. The alarm tries again every minute |
| `profile moved` | `size`, `lent`, `packed`, `ready`, `copied`, `unpacked`, `checked` | A profile came into a [new image](research/profile-updates.md). `size` is in MiB. The others are times in ms: until the old copy had started, until its archive was complete, until the new Container could take it, for the copy between the two, for unpacking it and for the comparison |
| `profile not moved` | `error`, `lent`, `packed`, `ready`, `copied`, `unpacked`, `checked` | One try failed. A time is missing if the try did not come that far. `Late profile` or `TimeoutError` means that the move took too long |
| `memory used` | `used`, `filled`, `total`, `killed` | A browser has closed, or its Container ended. In MiB, the most that was in use without the files that Linux keeps in memory while there is room, the same with them, and all there was. The guest looks once a second, so shorter peaks are missing. `used` and `filled` are rounded down to 16. `killed` is how many processes Linux ended for want of memory, or null if it does not tell |
| `files not stored`, `files not fetched` | `files`, `error` | A file can be missing in the bucket or in the browser. `files` is how many failed. `Late files`: the runtime no longer waited, but they can still arrive |
| `file request failed` | `method`, `error` | The bucket did not answer the guest |
| `screen not started`, `takeover refused` | `error`, `reason` | The owner cannot see the browser or act in it |
| `site not reached` | `reason` | A connection of Chrome that failed |
| `vault not opened`, `vault request failed`, `service request failed` | `reason` | Managed Pateat got no answer |
| `login refused` | `reason` | The Access assertion was not valid or could not be checked. Other refused logins only have their status in Cloudflare's line |
| `request failed` | `error` | The Worker answered 500 |

An `error` names the failure and what caused it, such as
`Unavailable browser < Lost browser`.

Cloudflare adds a line for each request, call and alarm, with its result and
time. There `$workers.outcome` tells whether Cloudflare ended it, for example
because of its memory. Such a line has no `task`: Cloudflare replaces IDs in an
address by `REDACTED`. `$metadata.requestId` joins it to Lustret's lines.

## Issues

[Workers Issues](https://developers.cloudflare.com/workers/observability/issues/)
groups the failures: each line with the level `error`, each uncaught exception,
each answer with a 5xx status and each run that Cloudflare ended. The owner
decided on 2027-01-02 to turn it on. Nobody had been told about failures, such
as 224 lines with "Network connection lost." within 6.5 days
([pateat#2739](https://github.com/risu729/pateat/issues/2739)). An agent looks
at the issues once a day, with
`GET /accounts/{account_id}/workers/observability/issues?status=active&service=lustret-runtime`.

An issue has nothing that the logs do not have. Its occurrences go after seven
days like the lines, but the issue stays with its title, the time of the first
and the last one and their number. For a line, the title is the line itself with
most values replaced by their kind, such as `<string>`. For an uncaught
exception it is the message, so what such a message says stays for longer than
the logs.

## What is in them

Lustret's own lines hold only what it made up itself: kinds, IDs, times and
numbers. [The logger](../mcp/log.ts) keeps the text of a plain `Error` up to
the first part that is not a plain word, and then writes `…`. So an address, a
header, a number or anything in quotation marks that a library puts into its
text stays out. A value made of plain words, such as a title or a name, would
stay in, so no error of Lustret may contain one. Any other kind leaves only its
name, since a `SyntaxError` quotes its input. Scripts, results, page titles,
account names and what the vault answers never go into a line. A site that was
not reached is not named either.

Cloudflare's lines have the address and headers of a request. It
[hides](https://developers.cloudflare.com/workers/observability/logs/workers-logs/#fetch-request-data)
the login and every header with `token` in its name, so the header with the
key of the objects, or with the token of the
[earlier public Worker](deployment.md#the-earlier-public-worker), has that word.
`redactQueryString` removes the query, which names the site of each connection.
The path of a request stays, and with it the names of files that the
[guest](research/lustret-files.md) or the owner's page moves. So do the header
with the path of an upload there and the address of the client.
