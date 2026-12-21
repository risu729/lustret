#!/bin/bash
set -euo pipefail

# Keep browser execution and the signing key on a private temporary mount.
cd /tmp
install -d -o guest -g guest -m 0700 out
install -m 0444 /scripts/pack.sh /tmp/pack.sh
as_guest=(setpriv --reuid guest --regid guest --init-groups --no-new-privs env HOME=/tmp/out)
"${as_guest[@]}" bash /tmp/pack.sh /checked

install -D -m 0555 /checked/browse /opt/lustret/browse
install -m 0555 /supervisor /opt/lustret/supervisor
install -D -m 0444 /checked/LICENSE /usr/share/doc/browse/LICENSE
install -D -m 0555 /scripts/browse.sh /usr/local/bin/browse
install -m 0444 out/browse.crx out/extension.id /opt/lustret/
install -D -m 0444 -t /opt/google/chrome/extensions out/*.json

version="$("${as_guest[@]}" /usr/local/bin/browse --version)"
expected="$(cat /checked/version)"
test "${version}" = "${expected}"
read -r _ deb </scripts/chrome.lock
chrome="$("${as_guest[@]}" /opt/google/chrome/chrome --version)"
test "${chrome% }" = "Google Chrome ${deb%-*}"

# Only the static executable and notices enter the browser image.
install -D -m 0555 /filesystem/tigrisfs /usr/local/bin/tigrisfs
cp -R /filesystem/licenses /usr/share/doc/tigrisfs
filesystem="$("${as_guest[@]}" /usr/local/bin/tigrisfs --version 2>&1)"
expected="$(cat /filesystem/version)"
test "${filesystem}" = "${expected}"
