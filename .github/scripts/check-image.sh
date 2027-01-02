#!/bin/bash
# Test a browser image without a network. Build it from nothing first, or with
# --built take the one that the build of the private Worker made. A release
# uploads that image as it is.
set -euo pipefail
# Only the checks beside this one need the token.
unset GITHUB_TOKEN
if [[ ${1-} == --built ]]; then
	id="$(jq --exit-status --raw-output .images.browser.localReference \
		runtime/.cloudflare/output/v1/containers/lustret-guest/container.config.json)"
else
	image="$(mktemp)"
	trap 'rm -f -- "${image}"' EXIT
	docker build --platform linux/amd64 --pull --no-cache \
		--iidfile "${image}" guest
	id="$(cat "${image}")"
fi
bash guest/check-image.sh "${id}" --hosted
[[ ${1-} != --built ]] || exit 0
# Try the probe that decides whether a release can keep an image. The build ended
# only once Debian had no more updates, so `updates` means that a mirror has got
# some since then or was behind, and says nothing against the image.
status="$(bash guest/check-updates.sh "${id}")"
echo "Debian package status is ${status}"
