#!/bin/bash
# Run the probe against an existing trusted local image without changing it.
set -euo pipefail
if [[ $# != 1 ]]; then
	echo "Supply one local Lustret image reference" >&2
	exit 2
fi
script="$(realpath -e -- "$0")"
guest="$(dirname -- "${script}")"
image="$(docker image inspect --format '{{.Id}} {{.Os}} {{.Architecture}} {{.Config.User}}' -- "$1")"
[[ ${image} =~ ^(sha256:[a-f0-9]{64})\ linux\ amd64\ 10001$ ]]
id="${BASH_REMATCH[1]}"
result="$(
	{
		cat "${guest}/debian.sh" || exit 1
		printf '\nrefresh_debian\ndebian_status\n'
	} | docker run --pull=never --rm --no-healthcheck --read-only --user 10001 --cap-drop=ALL \
		--security-opt=no-new-privileges --tmpfs /tmp:rw,nosuid,nodev,noexec,mode=1777,size=256m \
		--entrypoint /usr/bin/env --interactive "${id}" -i HOME=/tmp PATH=/usr/sbin:/usr/bin:/sbin:/bin \
		/bin/bash -seuo pipefail
)"
[[ ${result} == current || ${result} == updates ]]
printf '%s\n' "${result}"
