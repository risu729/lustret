#!/bin/bash
# Invoke from the pinned, built Recludat checkout.
set -euo pipefail
umask 077
revision="$(git rev-parse HEAD)"
test "${revision}" = c5b36b50f0472010c6855ef7e9ccb4902323f38d
test -f .build/bw_client_bg.wasm
test -f .build/credential_client_bg.wasm
test -x node_modules/.bin/esbuild
script="$(realpath -e -- "$0")"
dir="$(dirname -- "${script}")"
scratch="$(mktemp -d)"
trap 'rm -rf -- "${scratch}"' EXIT
ln -s "${PWD}/node_modules" "${scratch}/node_modules"
node_modules/.bin/esbuild --platform=node --format=esm --target=es2024 --bundle --minify \
	--alias:pateat="${PWD}/.reference" \
	--alias:@pateat/bitwarden="${PWD}/.reference/packages/bitwarden/src/index.ts" \
	--alias:@pateat/contracts="${PWD}/.reference/packages/contracts/src/index.ts" \
	'--external:@bitwarden/sdk-internal/*' --outfile="${scratch}/work.bundle.mjs" <"${dir}/work.mjs"
for i in 1 2 3 4 5 6; do
	node "${scratch}/work.bundle.mjs" "${i}" | tee -a "${scratch}/work.jsonl"
done
python3 "${dir}/verify.py" "${scratch}/work.jsonl"
