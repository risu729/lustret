#!/bin/sh
# Linux amd64, Go 1.27.5. Output is written next to this script.
set -eu
base=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
test ! -e "${base}/tigrisfs" && test ! -e "${base}/original" || exit 1
src=${1:?Pass a pristine copy of tigrisfs v1.2.7}
cp -R "${src}" "${tmp}/src"
cd "${tmp}/src"
export CGO_ENABLED=0
os=$(go env GOOS)
arch=$(go env GOARCH)
test "${os}/${arch}" = linux/amd64
go build -mod=readonly -o "${base}/original" .
patch --batch -p1 --dry-run <"${base}/no-100-continue.patch"
patch --batch -p1 <"${base}/no-100-continue.patch"
go test -mod=readonly ./core/cfg
go build -mod=readonly -ldflags "-s -w -X github.com/tigrisdata/tigrisfs/core/cfg.Version=1.2.7-local.1 -X github.com/tigrisdata/tigrisfs/core/cfg.DefaultEndpoint=https://storage.invalid" -o "${base}/tigrisfs" .
"${base}/tigrisfs" --version
