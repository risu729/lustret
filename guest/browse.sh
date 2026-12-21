#!/bin/sh
set -eu
read -r OPENCODE_BROWSER_STORE_ID </opt/lustret/extension.id
case "${OPENCODE_BROWSER_STORE_ID}" in
*[!a-p]*) exit 1 ;;
*) ;;
esac
test "${#OPENCODE_BROWSER_STORE_ID}" -eq 32
export OPENCODE_BROWSER_STORE_ID OPENCODE_BROWSER_AUTO_UPDATE=off
exec /opt/lustret/browse "$@"
