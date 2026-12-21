# Same-name Blob downloads and cookie deletion scope

Two local tests on 2026-12-21 JST used separate headless browser processes on
Linux, disposable profiles, synthetic data and a private Chrome DevTools
Protocol (CDP) pipe. The launches suppressed external name resolution and
routine background traffic and omitted sandbox-disabling flags. The available
record contains aggregate results only. The procedures below reconstruct the
checks from that record and the browser API definitions. The original scripts
and individual observations were unavailable for an independent rerun.

## Three tabs, one suggested filename

In each trial three tabs concurrently saved Blobs with the same suggested name.
Two carried distinct eight-byte payloads. The third was intentionally empty.
Each browser used a fresh profile for each of three trials.

| Browser | Files with matching source frame, unique download GUID, completion, size and contents |
| --- | --- |
| Chromium 156.0.8078.79 | 9 of 9 |
| Chrome for Testing 160.0.8195.19 | 9 of 9 |

To repeat the check locally, use an empty download directory per trial and a
private pipe to a new browser process. Keep the sandbox enabled and isolate the
process from external traffic and existing profiles.

1. Configure `Browser.setDownloadBehavior` with `allowAndName`, the directory
   and `eventsEnabled`. Subscribe to the browser download events before
   triggering any save.
2. Map each tab's main frame with
   [`Page.getFrameTree`](https://github.com/chromium/chromium/blob/160.0.8195.19/third_party/blink/public/devtools_protocol/domains/Page.pdl#L861-L865).
   Associate each frame with its expected bytes. Start all three saves without
   waiting for another to finish.
3. Match `Browser.downloadWillBegin.frameId` to the initiating frame. Require
   three distinct GUIDs. For each GUID, check `Browser.downloadProgress` for
   completion, then verify received byte count, actual file size and exact bytes
   against that frame's payload. Count the empty file only after its own
   completion event.
4. Close the browser and discard the profile and downloads. Repeat with fresh
   directories.

The experimental protocol in
[Chromium 156](https://github.com/chromium/chromium/blob/156.0.8078.79/third_party/blink/public/devtools_protocol/domains/Browser.pdl#L140-L196)
and
[Chrome 160](https://github.com/chromium/chromium/blob/160.0.8195.19/third_party/blink/public/devtools_protocol/domains/Browser.pdl#L139-L195)
permits the final file path to be absent. A reported path alone cannot prove the
file exists. The trials covered local files only. They excluded Chrome Stable,
concurrent extension control and
[publishing through mounted or remote storage](files.md).

## Cookie scope for a single child origin

In three comparisons on Chrome for Testing 160.0.8195.19, the two operations
removed different sets of ordinary, unpartitioned cookies. Each column shows the
same outcome in all three comparisons.

| Cookie scope | Tab CDP | Manifest V3 extension |
| --- | --- | --- |
| Child, host-only | Removed | Removed |
| Parent, host-only | Kept | Removed |
| Sibling, host-only | Kept | Removed |
| Parent, Domain attribute | Kept | Removed |
| Child, Domain attribute | Kept | Removed |
| Unrelated registrable domain | Kept | Kept |

To compare the APIs, use only a disposable profile and a synthetic parent at the
registrable domain, its child, a sibling and an unrelated site. Keep all traffic
local. Give the six cookies distinct test names so the two scopes on one host
can coexist.

1. Verify all six markers are present in the profile. On a tab target call
   [`Storage.clearDataForOrigin`](https://github.com/chromium/chromium/blob/160.0.8195.19/third_party/blink/public/devtools_protocol/domains/Storage.pdl#L108-L114)
   with the child origin and `storageTypes` set to `cookies`. Check all six
   scopes across the profile.
2. Reseed and verify the same six markers. Use a synthetic Manifest V3 extension
   with the `browsingData` permission to call
   [`chrome.browsingData.removeCookies`](https://github.com/chromium/chromium/blob/160.0.8195.19/chrome/common/extensions/api/browsing_data.json#L248-L262)
   with only the child origin in `origins`. Check all six scopes again. Retain
   presence counts by scope only.
3. Repeat the paired comparison three times in total, then discard the temporary
   profile and extension.

Chrome explicitly specifies
[registrable-domain scope for extension cookie removal](https://github.com/chromium/chromium/blob/160.0.8195.19/chrome/common/extensions/api/browsing_data.json#L42-L48).
The narrower CDP outcome is an observation on the tested build. In a preliminary
Chromium trial the browser-target Storage call returned an internal error and
the unpacked extension did not start. The comparison therefore used a tab target
and Chrome for Testing. Signed deployment, partitioned cookies,
[profile restoration](persistence.md) and server-side session revocation remain
outside this comparison.

[Browser research](./)
