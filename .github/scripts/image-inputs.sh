#!/bin/bash
# Print the files that the browser image is made of, one Git path per line. The
# build sees nothing that guest/.dockerignore does not name, so this list cannot
# drift from it.
set -euo pipefail
cd "$(dirname -- "$0")/../.."
{
	read -r first
	[[ ${first} == '*' ]]
	printf '%s\n' guest/Dockerfile guest/.dockerignore
	while IFS= read -r line || [[ -n ${line} ]]; do
		# A pattern would mean something else to Git.
		[[ ${line} =~ ^!([A-Za-z0-9_./-]+)$ ]]
		printf 'guest/%s\n' "${BASH_REMATCH[1]}"
	done
} <guest/.dockerignore
