# Profile archives, snapshots and cold starts

Experiments on 2026-12-14 and 15 JST used Cloudflare Containers and synthetic
browser data. A
[snapshot](https://developers.cloudflare.com/containers/guides/snapshots/)
captures filesystem state. Budget separately for browser startup, extension
attachment, reauthentication and data read after startup. See
[trial records](data/).

## Chromium startup

Debian trixie, headless Chromium 156 with browse 0.4.0. Every trial launched a
guest. The base image had no browser. Times are median ms from guest startup
except for the end-to-end column. [Startup rows](data/browse-starts.csv) include
failures.

| Source | DO | Size | n | First exec | Extension | Page | Worker through page |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |
| Base | Same | standard-1 | 5 | 92 | — | — | — |
| First snapshot | Same | standard-1 | 5 | 96 | 2308 | 2929 | — |
| Child | Same | standard-1 | 3 | 116 | 2324 | 2979 | — |
| Child | Same | standard-2 | 3 | 104 | 2369 | 2919 | — |
| Child after stale link cleanup | New | standard-1 | 3 | 162 | 2318 | 2905 | 3133 |

The first save took 11,186 ms for 510,933,612 bytes. Its child took 6,985 ms for
324,630 bytes. Each is a single measurement. After immediate termination one
persistent cookie was absent from the on-disk database. A later trial verified
the disk write after about 35 seconds and restored the persistent cookie and
local storage on all nine successful reads. This is evidence for testing the
marker, not a fixed 35-second delay.

Three untouched restores in new Durable Objects timed out at 15 s. An additional
diagnostic attempt found a SingletonLock pointing to a different host. With an
exclusively owned restored copy and no running Chrome, cleaning stale
SingletonLock, SingletonSocket and SingletonCookie allowed startup. Never remove
locks on a shared or running profile. Prefer a [normal close](persistence.md).

## Comparing archive and snapshot costs

Chrome 159.0.8154.58, browse 0.4.0, standard-1. The small profile was about 4.41
MB. The larger added 32 MiB of random data. Times in seconds. A cycle runs from
start through a browser read and clean close. Restoration can defer work past
first exec.

| Profile and format | Stored MB | Save | Disk ready | Cycle |
| --- | ---: | ---: | ---: | ---: |
| Small snapshot delta | 1.29 | 5.757 | 0.087 | 3.276 |
| Small tar.zst in R2 | 0.88 | 0.488 | 0.391 | 3.625 |
| Larger snapshot delta | 34.86 | 7.135 | 0.110 | 3.347 |
| Larger tar.zst in R2 | 34.44 | 1.405 | 0.895 | 3.800 |

Control without Chrome, same base, new standard-1 each time, three alternating
trials after sync. Timing only the snapshot API gave 6.974, 5.746, 5.990 seconds
for 464 bytes and 7.472, 7.299, 7.400 seconds for 33,564,431 bytes. The median
difference was 1.410 seconds. Even a tiny save incurred several seconds of
overhead.

### What determines archive size?

A local size-only inventory compared the profile directory plus Local State.
Rows are combinations of exclusions, not a safe deletion recipe. Removing
service worker state can break offline websites. Removing extensions or history
changes which state the user gets back.

| Exclusions | Raw MiB | tar.zst MiB |
| --- | ---: | ---: |
| None | 650.6 | 216.6 |
| Ordinary caches | 636.3 | 210.8 |
| Caches and CacheStorage | 517.4 | 170.4 |
| Caches and extensions | 310.5 | 86.0 |
| Caches, extensions and history | 187.7 | 62.4 |
| Previous row plus CacheStorage | 68.8 | 22.0 |

### Larger synthetic profiles

Each slash-separated series is in trial order. Storage size is compressed MiB.
Times are seconds. The larger first restores matter even when the median is
short.

| Added data | Archive | R2 save | Snapshot save | R2 ready | Snapshot ready | R2 cycle | Snapshot cycle |
| --- | ---: | ---: | ---: | ---: | --- | ---: | --- |
| 64 MiB | 64.5 | 2.275 | 7.902 | 1.405 | .102 | 4.577 | 3.603 |
| 6,450 small files | 211.0 | 13.283 | 10.846 | 15.576 | .118 / .115 / .162 | 21.427 | 3.057 / 3.317 / 3.345 |
| 512 MiB | 512.5 | 57.367 | 8.658 | 15.119 | .167 / .179 / .175 | 22.564 | 3.312 / 3.62 / 3.649 |
| 1 GiB | 1024.5 | 115.663 | 12.43 | 39.516 | 13.562 / .106 / .085 | 45.792 | 16.53 / 3.111 / 3.233 |
| 2 GiB | 2048.5 | 228.311 | 20.936 | 76.813 | 29.852 / .1 / .106 | 83.285 | 33.62 / 3.713 / 3.632 |

## Chain test

Start from one clean parent. Create two branches, one with 6,450 files of 100
KiB each and random first 34,000 bytes, the other with 2 GiB random data and a
further 256 MiB on cycle four. Read and update two cookies and local storage on
loopback, adding 256 KiB of random CacheStorage data each cycle. Close Chrome,
snapshot and destroy seven times. Restore once more on a different Durable
Object without saving.

All 16 cycles retained prior markers, counts and clean exit. Parent
relationships were checked across 17 snapshots. A preliminary tab selection
error was corrected before measurement. Excluding the reused first snapshot,
time to first exec on cycles 2–8 was 100/124/95/108/120/113/119 ms for small
files and 9716/131/89/90/90/101/158 ms for the large case. Median start through
close was 2909 and 3043 ms. The maximum large cycle was 12,484 ms. Restoring
after the extra 256 MiB took 90 ms.

Normal deltas were roughly 0.5–0.7 MB. The expansion added about 269 MB. Most
saves took six to seven seconds. New IDs were often fast. There was no direct
measure of host placement, cache hits or lazy reads and no full-profile scan.

## Design consequences

The selected v1 design reuses a compatible named snapshot. Start a fresh
generation when the image or profile is incompatible. Treat snapshots as a
cache. Keep an independent path to reauthenticate and rebuild across image
revisions. When saving asynchronously, reserve the generation, freeze writes,
persist and validate the result, then publish a new pointer only if the
generation still owns the profile. A second request must wait or resume from a
known checkpoint. Retain parent dependencies and test a fresh baseline before
retiring the old chain. Measure storage and write cost as well as readiness on
cache misses.

Retaining a parent for storage does not authorize another restore. The
[recovery proposal](lustret.md#isolation-and-recovery) permits retrying an old
checkpoint only if the failed run could not have changed site state. After a
possible logout, data removal or revocation, automatically reopening the last
successful snapshot could bring back an old login.

In the early Chromium snapshots all nine successful restores lost the session
cookie. The later Chrome session-restore trials varied the preference
explicitly. Restoring the paired profile and relay settings together worked
without repeating initial pairing. Two CLI invocations sharing the live relay
incremented a state counter from one to two. Tab numbers were reused after a
restart. Invalidate stale handles at each generation change.

Attempting to delete a parent with a child returned HTTP 409. Removing the child
first allowed both deletions. The tested service described a 30-day expiry
renewed by restore. Retaining two logical recovery points can require more than
two physical objects. Use an independent fresh base to cut the chain and verify
it before retiring its predecessors.
