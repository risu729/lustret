# Working on Lustret

Use English for repository artifacts and for all text that Lustret shows, such
as pages, errors and tool descriptions. Keep accepted behavior, experimental
observations and proposals distinct. Update the relevant design or measurement
record with the change. Include failures, versions and limitations.

Run `mise install --locked`, `mise run fix` and `mise run ci` before review.
Commit through the installed hook. Check new commits for both author and
committer attribution before publishing.

Use isolated synthetic profiles for tests. Keep profiles, keys, login data,
private routes, traces and real account identifiers out of the repository,
logs and uploaded artifacts. Do not distribute a Chrome image or its layers
through public artifacts or shared caches.

Prevent sites from taking Lustret for a bot and blocking it. Whether a site
forbids automation is no argument against a change for this, by the owner's
decision of 2027-01-02. Show the owner what such a change costs, with
measurements, before you merge it.

Keep browser operations separate from vault enrollment and management. Review
changes to public access, production credentials, paid resources and deployment
permissions with the owner before enabling them.
