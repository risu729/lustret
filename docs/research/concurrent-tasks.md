# Several tasks and one named profile

Lustret lends a [named profile](lustret.md#named-profiles) to one task at a
time. This record evaluates alternatives for
[issue 12](https://github.com/risu729/lustret/issues/12). It changes no access
or lease rule. An unnamed profile stays with its task in every case.

## What was tested

On 2026-12-24 UTC the [sharing trial](fixtures/session/sharing.mjs) ran real
Chrome Stable 159.0.8154.112 and browse 0.5.2 in the sandbox of the
[session trial](fixtures/session/). It drove the browser below the task session,
because the session forbids sharing. A loopback shop signs two synthetic users
in. Its refresh tokens work once, and reusing a spent one ends the login. The
last version of the trial passed in three of three runs.

### One live browser, tasks A and B in their own tabs

| Event | Observation |
| --- | --- |
| B lists the tabs of the relay | A's tab is there, and B can open another page in it by its number |
| Both run a script | They overlap, and both click |
| B stores a draft in the site's storage | A reads it |
| A's script is cancelled | B's script goes on. The answer to the cancel waits for it, because the runtime waits until no tab is busy. By the code it also ends network captures of B |
| B signs in as `second`, then A buys | A's page still shows `first`, the order is charged to `second` |
| B signs out | A is signed out |
| Both save `report.txt` | One file is left, the later one |
| B clears the data of the site | A's tab closes too |
| A closes the browser during B's script | B's script is lost with an unknown outcome |

Lustret could hide tab numbers, give each task its own download directory and
find another proof that a cancelled script has stopped. Operation results stay
separate, because each task has its own ledger.
The account, permissions, site storage and the browser process stay common. The
wrong account is the worst case, since no reply shows that anything went wrong.
[Clearing a site](runtime.md#running-a-whole-task) also resets its permissions,
which belong to the whole profile.

### Two copies of one saved profile

Both copies start signed in. After A refreshed its token, the site refused B's
and then also A's kept copy. Only one copy can become the next saved one.
Keeping A's lost a draft that B had stored. Keeping B's brought back a login
that A had ended in the browser only. Merging cookie and storage databases would
not repair the refused token.

## Comparison

| Choice | Effect on the other task | Cost |
| --- | --- | --- |
| Refuse while the profile is in use (today) | None at the same time. After an idle stop another task can use the profile and change it before the first one goes on | The caller tries again later |
| Wait inside the call | The same | Lustret answers within 45 seconds, before the Portal gives up. A profile returns after `close_session`, or after three idle minutes, and its save |
| Separate named profiles | None, unless the site itself limits sessions | One login for each profile, and a second browser of the five that an owner can have |
| Share one live browser | Account, storage, permissions, reset and shutdown | One browser fewer |
| Copy the saved profile | Lost or revived logins | A second browser of the five |

Sharing and copying were tried. The other rows follow from the design and its
tests.

The lease does not freeze a profile for a whole task. When a task is idle, its
profile goes back and it later gets the newest copy. Another task may have
signed out or switched the account in between. A script should therefore check
which account it uses before it changes anything, also in its own profile.

## Recommendation

Keep the exclusive lease and the refusal `profile_in_use`. `list_profiles`
already tells which profiles are busy. The refusal also says how the other task
uses the profile and, if it is idle, when it will begin to return it.
`close_session` returns a profile after its save, and an idle task does so after
three minutes, or after up to 30 if a call asked for that. Give a scheduled job
that must not wait its own named profile. A queue would need an order, a limit
and a way to tell a caller that its turn has come. Consider it only when real
refusals show a need.

One authority already decides which copy is the saved one. The existing tests
cover these races:

- [Owner's browsers](../../runtime/browsers.test.mjs): one run holds a profile,
  and a late or repeated release cannot affect a later run.
- [Task session](../../runtime/session.test.mjs): a start from a saved copy that
  fails before the first script keeps the copy. Also a call during
  a save, a failed or endless save, a late start, a lost reply about a profile,
  a crash, and a close during a script or a start. A copy that
  cannot be used is reported. An earlier copy never comes back.

## Limits of this evidence

The trial used loopback pages, one machine and a simulated Container. Other
sites may treat a second session or a spent token differently. The trial did not
ask for a permission in either task. That permissions are common follows from
the one profile.

The same trial showed that a second download with the same name replaces the
first. This also happened within one task, until
[Chrome chose the names](lustret-files.md#downloads-with-the-same-name).
