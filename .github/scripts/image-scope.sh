#!/bin/bash
# Tell whether the checks have to build and test the browser image:
# image-scope.sh <commit to compare with>
# Only skip it when the comparison proves that nothing the test uses has changed.
# That is more than the image itself is made of (image-inputs.sh).
set -euo pipefail
base="${1-}"
# A push can bring more commits than the checkout has.
if [[ ${base} =~ ^[0-9a-f]{40}$ ]] && ! git cat-file -e "${base}^{tree}" 2>/dev/null; then
	timeout 60 git fetch --quiet --no-tags --depth=1 origin "${base}" >&2 || true
fi
if git rev-parse --quiet --verify --end-of-options "${base}^{tree}" >/dev/null &&
	git diff --quiet --no-ext-diff "${base}" HEAD -- \
		guest managed runtime mcp cloudflare.config.ts vite.config.ts \
		package.json bun.lock bunfig.toml mise.toml mise.lock vitest.config.ts \
		docs/research/fixtures/delivery .github/workflows/ci.yml \
		.github/scripts/image-scope.sh .github/scripts/check-image.sh \
		':(exclude)*.test.mjs' ':(exclude)*.test.ts' ':(exclude)guest/test_*.py' ':(exclude)*/README.md'; then
	echo required=false
else
	echo required=true
fi
