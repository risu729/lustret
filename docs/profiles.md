# Choosing a profile

A profile holds the cookies and site data of Chrome, and so its logins. Each
task has one. [`open_session`](../mcp/server.mjs) tells agents the same rules in
short.

| Task | Profile |
| --- | --- |
| One task, with or without a login | A fresh one: call `open_session` without arguments. Its logins end with the task. |
| Work where a site has to stay signed in, such as a daily usage check or a site that asks for a code at each new login | A saved one for that purpose |

A fresh profile is the default because Lustret signs in by itself. A login is
rarely a reason to keep one.

## Saved profiles

- **One per purpose.** Name it after the work, such as "Cursor usage check". One
  profile for everything mixes the logins of unrelated work, and a second task
  has to wait for it.
- **Reuse.** Find it with `list_profiles` and pass its ID as `profile`. Pass
  `newProfile` only if none fits. Otherwise each run leaves another profile
  behind.
- **Recurring jobs.** Give each job that has to stay signed in a profile of its
  own and write its name into
  the instructions of the job. Runs of one job must not overlap. A profile is
  deleted after 29 days without use, so a job that runs less often signs in
  again each time and can use a fresh one.
- **In use.** A script in a profile that another task uses is refused with
  `profile_in_use`. Wait if the task needs these logins, and use a fresh profile
  if it does not. If two kinds of work meet like this again and again, give each
  its own.
- **Closing.** Call `close_session` at the end. It saves the profile and frees
  it for the next task.

## After a change of the network

A saved profile keeps the network that was chosen last. A site can end a login
that suddenly comes from another address. To use another network for one task
only, prefer a fresh profile. If it has to be the saved one:

1. Note its network from `list_profiles` before the change. Afterwards that
   shows only the new one.
2. At the end of the work call `open_session` with the profile and the earlier
   network, then `close_session`. This stores the choice even without a script,
   so the next task or scheduled job needs no `network`.
