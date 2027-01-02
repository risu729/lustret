#!/bin/bash
# Print the browser image that runs if this commit can keep it, or nothing if it
# needs another one.
set -euo pipefail

function rebuild() {
	echo "Building another browser image: $1" >&2
	exit 0
}

inputs="$(bash .github/scripts/image-inputs.sh)"
mapfile -t inputs <<<"${inputs}"
running="$(timeout 60 mise exec -- node .github/scripts/deploy.mjs image)" ||
	rebuild "the last one is unknown"
read -r base image <<<"${running}"
[[ -n ${image} ]] || rebuild "the last one is unknown"
git cat-file -e "${base}^{tree}" 2>/dev/null || rebuild "its commit is unknown"
git diff --quiet --no-ext-diff "${base}" HEAD -- "${inputs[@]}" ||
	rebuild "its inputs have changed"

# The credential lasts for five minutes, can only pull and stays out of the log.
# A registry or a mirror that does not answer must not hold up the release.
DOCKER_CONFIG="$(mktemp -d)"
export DOCKER_CONFIG
trap 'rm -rf -- "${DOCKER_CONFIG}"' EXIT
registry=registry.cloudflare.com
credentials="$(timeout 60 mise exec -- cf containers registries credentials generate "${registry}" \
	--expiration-minutes 5 --permissions pull --quiet)" || rebuild "no access to the registry"
username="$(jq --exit-status --raw-output .username <<<"${credentials}")" ||
	rebuild "no access to the registry"
jq --exit-status --raw-output .password <<<"${credentials}" |
	timeout 60 docker login "${registry}" --password-stdin --username "${username}" >/dev/null 2>&1 ||
	rebuild "no access to the registry"
timeout 300 docker pull --quiet --platform linux/amd64 "${image}" >/dev/null || rebuild "the last one is gone"

status="$(timeout 180 bash guest/check-updates.sh "${image}")" || rebuild "its packages could not be checked"
[[ ${status} == current ]] || rebuild "Debian has updates"
echo "Keeping the browser image of the last release" >&2
echo "${image}"
