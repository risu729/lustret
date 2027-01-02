#!/bin/bash
# Only skip the image when the comparison proves that its inputs are unchanged.
set -euo pipefail
base="${1-}"
if [[ ${base} =~ ^[0-9a-f]{40}$ ]] && git cat-file -e "${base}^{tree}" 2>/dev/null &&
	git diff --quiet --no-ext-diff "${base}" HEAD -- \
		guest managed runtime mcp cloudflare.config.ts vite.config.ts bun.lock mise.toml ':(exclude)*.test.mjs' \
		docs/research/fixtures/delivery .github/workflows/ci.yml \
		.github/scripts/image-scope.sh .github/scripts/check-image.sh \
		.github/scripts/deploy.mjs .github/scripts/kept-image.sh \
		':(exclude)guest/README.md' ':(exclude)managed/README.md' \
		':(exclude)docs/research/fixtures/delivery/README.md'; then
	echo required=false
else
	echo required=true
fi
