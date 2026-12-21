# Synthetic browser measurements

The December 14–15, 2026 trials used synthetic markers. Files retain trial
order. Times are milliseconds except where noted, sizes are bytes and blank
cells indicate missing or inapplicable observations. The data exclude deployment
details, internal logs, network addresses and user content. Temporary file
suffixes have been normalized.

| Dataset | Interpretation |
| --- | --- |
| [browse timings](browse-timings.csv) | Per-operation observations for [transport comparison](../runtime.md), including process exit. Group by case and method. Compute nearest rank by sorting and taking position ceil(n × p), starting at one. |
| [browse starts](browse-starts.csv) | Snapshot ancestry, instance class and same or new object. Keep timeout rows when estimating reliability. |
| [Chrome trials](chrome-trials.csv) | Cookie write/read pairs, cold starts, loads and snapshots. Match read rows to the preceding write. Browser script timings exclude Worker setup. |
| [Chrome controls](chrome-evidence.json) | Snapshot bytes, duration and the small-instance control. |
| [Profile comparisons](profile-evidence.json) | Each array uses the corresponding columns list. Includes pointer persistence on snapshot creation. |
| [Snapshot-only control](relay-snapshot-trials.json) | API latency after sync. Excludes pointer persistence. |
| [Large profiles](large-profile-trials.json) | Cold and repeated restores, archives and memory use. Cycle includes Chrome close. |
| [Snapshot chains](chain-fuse-trials.json) | Different marker sets per branch. Use cycles 2–8 for first use of a new snapshot ID. |
| [Streaming](fuse-streaming.json) | Local mock S3 events relative to source start. In an `fd` event, access mode 2 means `O_RDWR`. The 160 MiB repeat used corrected copy emulation. |
| [Expect control](tigrisfs-no-100-continue.json) | Per-request Expect headers and payload checks against a local mock. See [fixtures](../fixtures/). |

The files support recomputing the reported comparisons. They do not contain a
production profile or access to a live deployment.

## Additional controls

| Files | Scope and units |
| --- | --- |
| [Earlier controls](controls/) | [Complementary measurements](../controls.md) alongside the earlier tables. Keep trial and pair order, timeouts and disabled-Internet controls. |
| [Browser controls](browser-controls/) | [Storage, transfers, downloads, clicks and routing](../browser-controls.md), including preliminary observations and native test timings. |
| [Delivery and selection](delivery/) | [Chrome installations, release acquisition and login selection](../delivery-controls.md), with separate local and hosted cost assumptions. |
