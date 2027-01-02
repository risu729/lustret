#!/bin/bash
# Build both Workers and print a digest of what a release of them brings. If it
# equals the digest of the last release, only tools, tests or prose have changed.
set -euo pipefail

inputs="$(bash .github/scripts/image-inputs.sh)"
mapfile -t inputs <<<"${inputs}"
# The image takes minutes to build, so its inputs stand for it, the same ones as
# in kept-image.sh. This reference only keeps the build from making one.
BROWSER_IMAGE="registry.cloudflare.com/none/none@sha256:$(printf '0%.0s' {1..64})"
export BROWSER_IMAGE
mise run build >&2

runtime=runtime/.cloudflare/output/v1
mcp=mcp/.cloudflare/output/v1
# If the build ever writes elsewhere, stop here instead of finding no change.
for file in "${runtime}"/{containers/lustret-guest/container.config,workers/default/worker.config}.json \
	"${runtime}/workers/default/bundle/index.js" "${mcp}"/workers/default/{worker.config.json,bundle/index.js}; do
	[[ -s ${file} ]] || {
		echo "The build did not write ${file}" >&2
		exit 1
	}
done
{
	# The source maps only serve stack traces. The comments above each package name
	# a path that changes with tools such as TypeScript.
	find "${runtime}/containers" "${runtime}/workers" "${mcp}/workers" -type f ! -path '*/bundle/*.map' -print0 |
		LC_ALL=C sort --zero-terminated | xargs --null tail --verbose --lines=+1 |
		LC_ALL=C sed '/^\/\/ .*\/node_modules\/\.bun\//d'
	git ls-files --stage -- "${inputs[@]}"
} | sha256sum | cut --delimiter=' ' --fields=1
