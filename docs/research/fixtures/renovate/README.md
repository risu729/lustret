# Replaying update discovery

These fixtures exercise the
[December 21 controls](../../delivery-controls.md#update-discovery) against
Renovate 45.44.5 internals. [The experimental configuration](combo.json) uses
historical file paths. It has no effect on repository updates.

Copy these files into an empty scratch directory on Linux. Use Node 26.15.1,
Bun 1.5.0, local Node headers, a C++ build environment and util-linux.
Install the exact version and prepare the native RE2 binding. The
[attachment trial](attachments.mjs) checks the SHA-256 of the shared preset.
Keep the tests offline after acquiring dependencies.

```sh
printf '%s\n' '{"name":"renovate-replay","private":true}' > package.json
bun add --exact --ignore-scripts renovate@45.44.5
curl -fsSL https://raw.githubusercontent.com/risu729/renovate-config/d515f1d8ffa2bd54167814902dac9542cb1be28b/default.json -o shared-config.json
unshare -Urn sh -ec 'cd node_modules/re2 && ../.bin/node-gyp rebuild --nodedir="$(dirname "$(dirname "$(command -v node)")")"'
unshare -Urn node node_modules/renovate/dist/config-validator.js --strict combo.json
unshare -Urn node attachments.mjs
unshare -Urn node deb.mjs
```

The [Debian trial](deb.mjs) replays a synthetic minimal package list to
avoid depending on the previous contents of a rolling mirror. This checks
package selection, version comparison and rewriting. The [original
test](../../delivery-controls.md#test-inputs) used a separately authenticated
Google index. This replay cannot establish package authenticity.
