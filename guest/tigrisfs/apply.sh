#!/bin/bash
# Retire this check and the patch together once upstream behavior is reviewed.
set -euo pipefail
digest=9994d4d2883292cb259204ca04d4efeaf9f38e57f525affac89b7f08d1cd0cc0
actual="$(sha256sum <"$1")"
if [[ ${actual%% *} != "${digest}" ]]; then
	echo "Unexpected TigrisFS patch digest" >&2
	exit 1
fi
if grep -Eq 'no-100-continue|No100Continue|S3Disable100Continue' core/cfg/*.go; then
	echo "Upstream now handles Expect. Review removal of the local patch." >&2
	exit 1
fi
git apply --check --whitespace=error-all "$1"
git apply --whitespace=error-all "$1"
