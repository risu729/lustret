#!/bin/bash
# Build the browser image from nothing and test it without a network.
set -euo pipefail
# Only the checks beside this one need the token.
unset GITHUB_TOKEN
image="$(mktemp)"
trap 'rm -f -- "${image}"' EXIT
docker build --platform linux/amd64 --pull --no-cache \
	--iidfile "${image}" guest
id="$(cat "${image}")"
bash guest/check-image.sh "${id}" --hosted
status="$(bash guest/check-updates.sh "${id}")"
echo "Debian package status is ${status}"
test "${status}" = current
