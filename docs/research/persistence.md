# What survives a browser restart?

On 2026-12-14 JST a Debian trixie container test with headless Google Chrome
159.0.8154.58 and browse v0.4.0 wrote a synthetic session cookie, persistent
cookie and local storage, then restarted Chrome in the same container with the
same profile. Each combination below had one write and restart pair.

| Restore previous session | Exit requested | Session cookie on restart | Singleton links left behind |
| --- | --- | --- | --- |
| On | `Browser.close` | Present | 0 |
| Off | `Browser.close` | Absent | 0 |
| On | SIGTERM | Present | 3 |
| Off | SIGTERM | Absent | 3 |

Persistent cookies and local storage survived all four pairs. In this sample the
[startup setting](https://chromium.googlesource.com/chromium/src/+/HEAD/components/policy/resources/templates/policy_definitions/Startup/RestoreOnStartup.yaml)
predicted session cookie restoration. Shutdown method affected the files left
behind.

To repeat, use a disposable profile and local page. Change only the startup
setting and exit request. Wait for process exit, inspect the profile, then
reopen it and read each marker separately. Repeat across a fresh container
before drawing conclusions about snapshot durability. The small sample gives no
guarantee about crashes or other builds.

[Synthetic Chrome trials](data/chrome-trials.csv) ·
[Supplementary controls](controls.md)

## Verify process exit separately from disk persistence

Chrome ran as a non-root user. The inspected renderer had no effective
capabilities, NoNewPrivs set, three PID namespace levels and seccomp mode 2 with
one filter. The guest init process showed seccomp mode 0. The extension
connected on this run. This checks selected process properties on that image. It
cannot certify the isolation of arbitrary extension code.

The controller held a private pipe to send `Browser.close` and waited for
process exit before saving. Across [all trial rows](data/chrome-trials.csv), 55
of 55 normal close requests left no Singleton links and both SIGTERM trials left
three. Separately, after clean close, snapshot and guest destruction, 12 of 12
launches from another Durable Object restored both cookie types, local storage
and the last test tab URL with session restoration enabled. The browser reloaded
the tab. Page execution, an active chat and the site's server-side session are
separate. Close unneeded tabs and select the correct exit before restoration can
generate any network requests.

## Temporary profile resumption

On 2026-12-21 UTC the [idle trial](fixtures/idle/) ran Chrome Stable
159.0.8154.112 with Go 1.27.5, Node 26.15.1, Python 3.13.5 and bubblewrap
0.12.0. Nine launches yielded six clean closes, one lost input stream
and two interrupted runs. Three of five staged profile copies became
available. Expiry and revocation during a save prevented the other two.
A normal exit preference survived input loss even though the supervisor
refused to acknowledge a clean close.

That run used an unnamed `close` line. The fixture now names each request,
as the supervisor requires. It has not been run again since that change.

At 86,399,999 ms after admission, the same task consumed the saved handle
and the browser kept a synthetic preference. Another task received a
fresh profile. At 86,400,000 ms after the new admission, the task could
no longer resume, even after a database restart and clock rollback.

The controller supplied the time, authorization and inactivity events.
It copied just the profile in temporary memory after the guest wrapper
exited. A Cloudflare Container may need to capture the stopped browser
while the guest manager is still running and publish the handle only
after guest shutdown. This trial measured neither provider snapshots
and retention nor the recovery of a login, tab or form.

### Keeping the connection while idle

On 2026-12-23 UTC the [connection trial](fixtures/idle-connection/) ran the
[browser controller](../../runtime/browser-run.mjs) in SQLite-backed
Durable Objects with Node 26.15.1, Miniflare 5.20261216.0 and workerd
1.20261217.1. One object of each kind ran for 205 seconds before a request
asked it to close. No client was connected in between.

| Kind | Same object after 205 seconds | Exit confirmed |
| --- | --- | --- |
| No pending work | No | No browser |
| One endless promise in `waitUntil` | No | No browser |
| An alarm every minute without pending work | No | No browser |
| Controller, guest in the same isolate | Yes | Yes |
| Controller, guest over HTTP on loopback | Yes | Yes |

The controller combines both controls. Its object sets an alarm every minute
and calls `hold`, which passes the run to `waitUntil` again. In a separate
trial a timer that only renewed pending work every 20 or 60 seconds did not
keep the object either. Every SQLite row survived.

Cloudflare
[documents](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/)
that one pending operation prevents eviction for up to 15 minutes. This local
runtime did not show that, so production may differ. The trial used neither
Containers nor Chrome. It ended before the 15-minute limit, so it does not
show that calling `hold` again renews the time or is needed at all.
Deployments and host failures still end the connection.

## Time to the first useful action

Same child snapshot, new standard-1 guest, restore enabled. Median ms across
three trials per mode from the start of the guest script. This excludes Worker
setup, guest preparation and copying the harness.

| Startup mode | Extension connected | Page read |
| --- | ---: | ---: |
| Normal | 1872 | 2153 |
| Extra blank tab | 2084 | 2397 |
| No startup window | 1654 | 2260 |
| Blank tab with background traffic, component updates, sync and GPU disabled | 2169 | 2450 |

The earliest extension event did not produce the earliest result. A separate
basic trial took 4178 ms just for setup through first exec. Measure that
separately. For sequences of actions, reusing a browser can save more than
changing startup flags.

## Memory and CPU

Disable session restore. Open a light page, then draw 12,000 cards and 20,000
rectangles on a 2400 × 1600 canvas, then open another light page. Mix normal,
blank and reduced-background startup modes evenly on the completed
configurations. Timings are median ms. The cgroup peak includes page cache.

| Instance | n | First page | Heavy increment | Next increment | Max MiB |
| --- | ---: | ---: | ---: | ---: | ---: |
| lite, 1/16 CPU, 256 MiB | 1 | Incomplete | — | — | 256 |
| basic, 1/4 CPU, 1 GiB | 6 | 4304.5 | 2455 | 805.5 | 912 |
| custom, 1/2 CPU, 1 GiB | 3 | 1969 | 831 | 241 | 907 |
| standard-1, 1/2 CPU, 4 GiB | 6 | 2172 | 1262.5 | 412.5 | 925 |

The lite trial was manually stopped after about 56 seconds. The sampled OOM kill
count was zero. Exit 137 alone cannot identify the cause. One public population
table with about 10,000 DOM elements took 1161, 1812 and 1800 ms on basic,
custom and standard-1 respectively. Those single observations cannot rank the
instances. A few tabs fitting in 1 GiB leaves little headroom for extensions and
concurrent transfers.
