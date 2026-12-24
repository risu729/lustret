# Keeping logins across image updates

A Container snapshot
[restores only onto its own image](https://developers.cloudflare.com/containers/guides/snapshots/#create-a-container-snapshot).
Today a [named profile](lustret.md#named-profiles) therefore starts fresh after
every image update. The owner accepted this for the first version. This record
evaluates the alternatives for
[issue 22](https://github.com/risu729/lustret/issues/22). Nothing here is
implemented or approved.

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
new image beside it. `tar` in the first writes the profile directory to its
output, and that stream goes to `tar` in the second. An object has only one
Container, so the move needs a second object beside the one of the task.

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
| Start fresh (today) | Nothing to maintain | A new login on every site after each update |
| Move the profile once after an update | No stored archive, no bucket, no key | Two Containers for a short time. The old image must stay in the registry. Depends on whether an old snapshot still starts |
| Archive in R2 at every save | Independent of snapshots and images | A bucket, encryption, retention and deletion for live logins. Every save takes longer. An [earlier trial](storage.md#larger-synthetic-profiles) needed 57 s for 512 MiB |

The local types also contain `directorySnapshots`, which would mount one saved
directory in another image. Cloudflare's documentation does not mention it, so
do not build on it. Check again when Cloudflare documents it.

## Recommendation

Move the full profile directory once, on the first use after an update. A
smaller list of files saves little work and can miss what a later Chrome adds.
Keep the current rules:

1. The task holds the profile before either Container starts. Neither gets
   internet access during the copy. Both count as browsers of the owner. The
   profile is free again only after both are confirmed stopped, also when the
   object of the task was lost during the copy.
2. The old Container only reads. Chrome never starts in it.
3. The copy is complete only if the stream did not break, both `tar` processes
   ended with 0 and both sides list the same files and sizes. Refuse a copy that
   contains a lock of Chrome, because it was not closed cleanly.
4. Mark the old copy as used only when Chrome is about to start with the
   complete new directory. Until then a failure leaves the old copy as it was.
   The next clean save belongs to the new image.
5. If the old snapshot does not start or the copy fails, tell the caller.
   Starting fresh would replace the saved login, so it needs a decision whether
   that happens at once or after another try.

Managed Pateat has a
[new extension ID](delivery-controls.md#installing-and-replacing-extensions) in
every release. Its own data does not move to the new ID, and an old copy of it
stays in the profile. Decide what to delete before building this.

**Retention.** Starting the old snapshot
[renews its 30 days](https://developers.cloudflare.com/containers/guides/snapshots/).
Delete it after the first save with the new image, so that the logins are not
kept twice. Snapshots that it was built on hold older logins. Cloudflare deletes
only those without children, so delete the newest first. The runtime cannot do
this today: deleting needs Cloudflare's API and a token that may write
Containers, which is a decision of its own. Without it the old logins remain for
up to 30 days. Keep an old image until every profile has moved. After 30 days
without use there is nothing left to move.

**Rollouts.** During a gradual deployment or after a rollback a profile could
move back. The probe found no loss when going back, but only for these versions.

## What Cloudflare must show first

- An old snapshot must still start after the Worker was deployed with another
  image, and also some days later. The documentation does not say so. If it does
  not, only the archive remains.
- A lost Container must show in the exit code, because its output can end
  cleanly.
- Two Containers must fit in the account's limits while five browsers run.
- Measure the copy for a real profile size.

Use synthetic data for these checks.
