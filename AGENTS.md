# Working on Lustret

Use English for repository artifacts. Keep accepted behavior, experimental
observations and proposals distinct. Update the relevant design or measurement
record with the change. Include failures, versions and limitations.

Run the [offline tests](docs/research/fixtures/#additional-tests) before
review. Check new commits for both author and committer attribution before
publishing. Dependency updates are disabled during setup.

Use isolated synthetic profiles for tests. Keep profiles, keys, login data,
private routes, traces and real account identifiers out of the repository,
logs and uploaded artifacts. Do not distribute a Chrome image or its layers
through public artifacts or shared caches.

Keep browser operations separate from vault enrollment and management. Review
changes to public access, production credentials, paid resources and deployment
permissions with the owner before enabling them.
