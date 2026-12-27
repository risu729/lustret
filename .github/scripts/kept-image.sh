#!/bin/bash
# Print the browser image of the last release if this commit can keep it, or
# nothing if it needs another one. The argument is the commit of that release.
set -euo pipefail
base="${1-}"

function rebuild() {
	echo "Building another browser image: $1" >&2
	exit 0
}

if [[ ! ${base} =~ ^[0-9a-f]{40}$ ]] || ! git cat-file -e "${base}^{tree}" 2>/dev/null; then
	rebuild "no complete release"
fi
git diff --quiet --no-ext-diff "${base}" HEAD -- guest \
	':(exclude)*.test.mjs' ':(exclude)guest/test_*.py' ':(exclude)guest/README.md' ||
	rebuild "its inputs have changed"

image="$(mise exec -- node .github/scripts/deploy.mjs image)" || rebuild "the last one is unknown"
[[ -n ${image} ]] || rebuild "the last one is unknown"

# The credential lasts for five minutes, can only pull and stays out of the log.
DOCKER_CONFIG="$(mktemp -d)"
export DOCKER_CONFIG
trap 'rm -rf -- "${DOCKER_CONFIG}"' EXIT
registry=registry.cloudflare.com
credentials="$(mise exec -- cf containers registries credentials generate "${registry}" \
	--expiration-minutes 5 --permissions pull --quiet)" || rebuild "no access to the registry"
username="$(jq --exit-status --raw-output .username <<<"${credentials}")" ||
	rebuild "no access to the registry"
jq --exit-status --raw-output .password <<<"${credentials}" |
	docker login "${registry}" --password-stdin --username "${username}" >/dev/null 2>&1 ||
	rebuild "no access to the registry"
docker pull --quiet --platform linux/amd64 "${image}" >/dev/null || rebuild "the last one is gone"

status="$(bash guest/check-updates.sh "${image}")" || rebuild "its packages could not be checked"
[[ ${status} == current ]] || rebuild "Debian has updates"
echo "Keeping the browser image of the last release" >&2
echo "${image}"
