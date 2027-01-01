# Keeping logins across image updates

A Container snapshot
[restores only onto its own image](https://developers.cloudflare.com/containers/guides/snapshots/#create-a-container-snapshot).
The runtime therefore [moves the profile](#what-the-runtime-does) of an earlier
image into the current one. This record compares the choices for
[issue 22](https://github.com/risu729/lustret/issues/22) and says what
Cloudflare [has shown so far](#what-cloudflare-has-shown).

## Can a newer Chrome use the profile?

On 2026-12-24 UTC the [profile probe](fixtures/profile-update/probe.mjs) moved
one synthetic login between Chrome Stable 158.0.8127.107, Stable 159.0.8154.112
and Beta 161.0.8219.4. The login had a persistent, a session and a partitioned
cookie, localStorage, an IndexedDB database, a cache, a service worker and a
location permission. Two frames of different sites each stored their own data.

| Profile opened | Lost |
| --- | --- |
| Full copy, in the same Chrome | The session cookie only |
| Full copy, 158 → 159, 158 → 161 and 158 → 159 → 161 | The session cookie only |
| Full copy, back from 161 to 159 or 158, and from 159 to 158 | The session cookie only |
| Cookie database only, with or without `Local State` | Everything except the persistent and partitioned cookies |
| Cookies, `Preferences` and the site storage directories | The session cookie only |
| Killed right after the login, stale lock links removed | Different in each run: up to all cookies, localStorage and the permission |
| Cookie database with a later schema, or filled with zeros | All cookies. A new login then survived a restart |

- A **session cookie** ends with the browser in every case, also without an
  update.
- All cookies had the prefix `v10` and worked without `Local State`, so the copy
  itself holds all that is needed to read them. Without a keyring Chrome on
  Linux uses its
  [plain text store](https://chromium.googlesource.com/chromium/src/+/main/docs/linux/password_storage.md).
  Treat any copy of a profile as readable logins.
- A cookie database that Chrome cannot read costs the login. It did not stop
  Chrome. Other damaged files were not tried.
- After an unclean exit the profile may be incomplete. Keep today's rule and
  save only after a confirmed clean exit.

These versions shared one cookie schema, number 24. A later change of the schema
can behave differently, most of all when going back.

## Moving the profile without a bucket

The runtime can start the old image from its snapshot, without Chrome, and the
new image beside it. In the first trial `tar` in the old one wrote the profile
directory to its output, and that stream went to `tar` in the new one. An object
has only one Container, so the move needs a second object beside the one of the
task.

The [move trial](fixtures/profile-update/move.mjs) did this with the local
Workers runtime, Docker and random files. Contents, owners, modes, links and
times were the same. Both images were one local image under two names, so a
change of the system or of `tar` was not tested.

| Data | Start both | Copy |
| --- | ---: | ---: |
| 64 MiB | 0.6 to 0.7 s | 0.3 to 0.4 s |
| 512 MiB | 0.6 to 0.7 s | 2.3 to 2.9 s |

The times are from several runs on one machine. Cloudflare's network and disks
will differ. Two failures need care:

- When the old Container ended halfway, the stream ended as if it were complete.
  The receiving `tar` noticed the cut archive, which it cannot if the cut falls
  between two files. The exit code of the old `tar` showed the failure.
- When the old `tar` could not read a file, the stream and the receiver both
  looked successful. Again only the exit code of the old `tar` showed the gap.

In an earlier version of the trial the stream itself failed, and the receiving
`tar` did not end. Kill it then.
Never use what a failed copy wrote.

## Comparison

| Choice | Benefit | Cost |
| --- | --- | --- |
| Start fresh | Nothing to maintain | A new login on every site after each update |
| Move the profile once after an update (chosen) | No stored archive, no bucket, no key | Two Containers for a short time. The old image must stay in the registry. Depends on whether an old snapshot still starts |
| Archive in R2 at every save | Independent of snapshots and images | A bucket, encryption, retention and deletion for live logins. Every save takes longer. An [earlier trial](storage.md#larger-synthetic-profiles) needed 57 s for 512 MiB |

The local types also contain `directorySnapshots`, which would mount one saved
directory in another image. Cloudflare's documentation does not mention it, so
do not build on it. Check again when Cloudflare documents it.

## What the runtime does

A release [keeps the image](../deployment.md) if nothing in it would change, so
most releases move no profile.

The first use after an update moves the profile directory once, without
`Default/Cache` and `Default/Code Cache`. Chrome fills those two again, and they
seem to be [most of a profile](#a-large-profile-came-too-late).
Everything else moves, because a list of what to keep could miss what a later
Chrome adds. The code is in [move.mjs](../../runtime/move.mjs).

1. The task holds the profile and has started its Container from the current
   image. Neither Container gets internet access during the copy.
2. A second object of the same class starts the old copy. Chrome never starts
   there. That Container is needed for the move only and does not count as one
   of the owner's five browsers. It writes an archive of the profile to its
   disk. The new Container takes it in 16 parts at once and unpacks it when all
   have arrived.
3. The copy is complete only if no stream broke, every part has its full size,
   every process ended with 0 and both sides have the same names, kinds, modes,
   sizes and links, apart from the two caches. A copy with Chrome's lock is
   refused, because Chrome did not close it. Only then the directory gets the
   name that Chrome uses.
4. The old copy stays recorded until the first script or the owner's takeover is
   sent to Chrome. If the task is lost before that, the next start tries again.
5. A failed or late move leaves nothing behind. It is tried once more, with
   another object. Both tries together may take five minutes, and the start
   of a restored browser seven minutes in total.
6. If that fails too, or the new Container or Chrome ends before that, the call
   is refused with `logins_unavailable`. Nothing ran, the old copy stays, and
   the same operation ID can be used again. Only when a named profile could not
   be opened three times and for an hour, the browser starts without the saved
   logins, because the old copy may never start again. If it can move after all,
   it counts as used as soon as Chrome is about to start. The first result of a
   script then has `loginsLost`. The old copy still stays until that result, a
   site reset or the owner's takeover. The next save then replaces it. A copy
   that could be read and only took too long is not given up like this, until it
   expires 29 days after it was saved. A task
   without a name ends as usual, a day after its last use.

An alarm stops the second Container after five and a half minutes, also if the
object of the task was lost. It holds a copy of its own, so it cannot change the
profile.

Until 2026-12-25 the limit was one minute, and the browser started without the
logins at once. On that day a synthetic profile lost everything like this.

Until later on that day, the old copy counted as used as soon as Chrome was
about to start. A synthetic profile had moved in 22 seconds, its browser ended
within the next 9, and the profile started empty without a word. Now a profile
that had logins and starts without them always gives `loginsLost`.

These are the times on Cloudflare from the call to the first line of the script:

| Start | Time |
| --- | ---: |
| New profile | up to 16 s |
| Saved profile, same image | about 6 s |
| Move of a small profile | 40 to 54 s |
| Move of 126 MB of site data | 27 to 56 s |
| Move of 126 MB of site data, 22 hours later | about 90 s |
| Move of a small profile, old image used 4 minutes before | 28 s |
| Move of 126 MB right after another move | 69 s, with the logins lost |

So a large part of the time does not depend on the profile. We assume that
Cloudflare fetches the old image then. Two moves at the same moment and a
refusal have not been tried there.

Every image has its own ID for the browse extension. On 2026-12-25 UTC a trial
with Chrome 159.0.8154.112 opened one profile with three such IDs in turn. Each
time Chrome removed the old extension and its files and installed the new one,
scripts worked at once, and a cookie and localStorage were still there. Managed
Pateat has a
[new extension ID](delivery-controls.md#installing-and-replacing-extensions) in
every release too. Its own data does not move to the new ID. Check that Chrome
removes the old one before Pateat is deployed.

**Retention.** Starting the old snapshot
[renews its 30 days](https://developers.cloudflare.com/containers/guides/snapshots/).
The runtime cannot delete it: that needs Cloudflare's API and a token that may
write Containers, which is a decision of its own. The old logins therefore
remain for up to 30 days. Keep an old image until 30 days after a later release
replaced it. Then every copy that needs it has moved or expired.

**Rollouts.** During a gradual deployment or after a rollback a profile can move
back. The probe found no loss when going back, but only for these versions.

## What Cloudflare has shown

- An old snapshot still starts after the Worker was deployed with other images.
  On 2026-12-26 UTC a copy that was 30 hours old started without `loginsLost`,
  but it had held no site data. Another one, 22 hours old, still had its cookie,
  its localStorage and its IndexedDB database of 126 MB. They were not compared
  byte for byte. The documentation does not promise this, and nobody has tried a
  copy that is weeks old. If Cloudflare refuses one, the call gives
  `logins_unavailable` first, and the logins are lost only after
  [three tries and an hour](#what-the-runtime-does).
- That second call took about 90 seconds to reach the script. The move is only a
  part of it and could take 150 seconds then. A profile in real use
  [took longer](#a-large-profile-came-too-late).
- Nobody has checked on Cloudflare whether a lost Container shows in the exit
  code or in the lists.

The list above used synthetic data, apart from that profile.

### A large profile came too late

On 2026-12-30 between 22:52 and 23:05 UTC a named profile in real use failed to
move four times, each time at the limit of 150 seconds. On 2026-12-31 at 05:16
UTC it moved in 143 seconds with its logins
([issue 236](https://github.com/risu729/lustret/issues/236)). Had it failed once
more, the browser would have started without them. Another one had
taken 128 seconds on 2026-12-29. Cloudflare's metrics of the Containers, one
value every 10 seconds, show where the time went:

| Move | Places, old and new | Until the copy began | Copy | Data in memory grew by |
| --- | --- | ---: | ---: | ---: |
| 12-29, moved | Ashburn, Atlanta | under 10 s | about 110 s | 6.5 MB/s |
| 12-30, first try | Tokyo, Tokyo | about 60 s | cut at 90 s | 6.2 MB/s |
| 12-30, second try | Tokyo, Tokyo | under 10 s | cut at about 145 s | 5.9 MB/s |
| 12-31, moved | Tokyo, Osaka | under 10 s | about 135 s | 8.1 MB/s |

The growth is only a rough measure of the copy, because each side keeps files in
memory that it reads or writes. It was about the same in North America and in
Japan, and both processors were nearly idle. So the move of the tasks to Japan
was probably not the cause, except perhaps for the slow first start. What limits
the speed is not known.

The size was the first suspect. The disk of the old Container held 1391 MB, and
an image with a new profile holds 767 MB. That leaves about 620 MB for the
profile, but the memory grew by about 1090 MB during the move that succeeded.
This difference is not explained.

In a trial with Playwright's Chromium, a profile that had opened six large sites
had 30 MiB, of which `Cache` had 23 and `Code Cache` 3. What the profile in real
use holds was not looked at. Since then these two stay behind, and the
[log](../logs.md) has the size and the times of each move.

On 2026-12-31 at 14:43 UTC a synthetic profile with 200 MB of site data moved
into a new image without those two directories. Its archive had 306 MiB. The old
copy was ready after 11.4 seconds, the copy took 13.2, and the browser had
started after 28.4. Its data was there. The new Container had 4 GiB of memory.

The profile in real use did not get fast enough by this. It held 656 MiB without
the two directories, so the caches had not been most of it:

| Start (UTC) | Copy | Result |
| --- | ---: | --- |
| 12-31 21:00 | 111 s, 6.2 MB/s | moved |
| 01-01 05:17 to 05:43, five tries | cut at 133 to 149 s | `logins_unavailable` |

The synthetic profile had copied 306 MiB at 24 MB/s. So the next guess was that
Cloudflare fetches a file of a started copy only when something reads it, and
that `tar`, which reads one file after the other, mostly waits. Since 2027-01-01
at 07:25 UTC the old Container read up to 64 batches of files at once, ahead of
`tar`. The move got five minutes instead of 150 seconds, and a copy that is only
slow was kept. These are the moves after that, with the places of both
Containers and of their objects:

| Profile | Old Container, object | New object, Container | Size | Copy |
| --- | --- | --- | ---: | ---: |
| Synthetic, 20,000 small files | Seoul, Seoul | Seoul, Seoul | 744 MiB | 17 s, 45 MB/s |
| Synthetic, few large files | Osaka, Osaka | Osaka, Osaka | 312 MiB | 11 s, 28 MB/s |
| Synthetic | Tokyo, Tokyo | Osaka, Osaka | 120 MiB | 15 s, 8 MB/s |
| In real use | Osaka, Tokyo | Osaka, Tokyo | 657 MiB | 169 s, 4 MB/s |

The profile in real use moved with its logins, but only because of the longer
limit. The old Container had read all of it into memory within 20 seconds. The
new one then received it evenly until the end. So reading was not what took the
time. The copy was slow where the data had to go from one place to another, and
slowest where it did so three times. That fits a stream that sends only a little
before it waits for the other side. Cloudflare's documentation gives no such
limit, and the places cannot be chosen.

The archive therefore crosses in 16 parts at once, each with its own stream.
This went live at 10:47 UTC on 2027-01-01. Right after that, three synthetic
profiles moved five times from Osaka to Tokyo. Two of them moved twice, because
no script had used the first browser:

| Profile | Old Container, object | New object, Container | Size | Archive | Copy | Unpacking | Browser after |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |
| 20,000 small files | Osaka, Tokyo | Osaka, Tokyo | 736 MiB | 4.1 s | 12.0 s, 64 MB/s | 3.7 s | 23 s |
| 20,000 small files | Osaka, Osaka | Osaka, Tokyo | 736 MiB | 4.1 s | 5.9 s, 131 MB/s | 3.4 s | 28 s |
| Few large files | Osaka, Tokyo | Osaka, Tokyo | 312 MiB | 1.2 s | 4.7 s, 70 MB/s | 0.9 s | 10 s |
| Few large files | Osaka, Osaka | Tokyo, Tokyo | 312 MiB | 1.2 s | 2.8 s, 115 MB/s | 1.0 s | 8 s |
| Other site data | Osaka, Osaka | Tokyo, Tokyo | 120 MiB | 0.5 s | 1.1 s, 115 MB/s | 0.4 s | 28 s |

The first row took the same way as the profile in real use, which had copied
657 MiB in 169 seconds. It was about 16 times as fast, which fits a limit for
each stream. What sets that limit is not known. In the second and the last row
the old Container took 12 and 23 seconds to start, in the others half a second.

After the moves of the first and the third row the data was looked at: all
20,000 files and the localStorage entry of the one, and the 200 MB of site data
of the other were there.
