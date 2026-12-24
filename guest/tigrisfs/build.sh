#!/bin/bash
# Run from an empty disposable directory, first with "fetch", then "build".
set -euo pipefail
umask 022
script="$(realpath -e -- "$0")"
recipe="$(dirname -- "${script}")"
pin="$(cat "${recipe}/../tigrisfs.lock")"
[[ ${pin} =~ ^tigrisdata/tigrisfs\ (v[0-9]+\.[0-9]+\.[0-9]+)\ ([a-f0-9]{40})$ ]]
tag="${BASH_REMATCH[1]}"
commit="${BASH_REMATCH[2]}"
change=f4a9141dd6aa388bb442485937da3243a0d315e8
export GOWORK=off GOTOOLCHAIN=local GOENV=off CGO_ENABLED=0
host="$(go env GOHOSTOS GOHOSTARCH)"
[[ ${host} == $'linux\namd64' ]]

if [[ ${1-} == fetch ]]; then
	mkdir source
	git -C source init -q
	git -C source fetch -q --no-tags --depth=1 https://github.com/tigrisdata/tigrisfs.git "refs/tags/${tag}:refs/tags/${tag}"
fi
fetched="$(git -C source rev-parse --verify "refs/tags/${tag}^{commit}")"
if [[ ${fetched} != "${commit}" ]]; then
	echo "TigrisFS tag does not match the pinned commit" >&2
	exit 1
fi
if [[ ${1-} == fetch ]]; then
	git -C source checkout -q --detach "${commit}"

	curl --fail --show-error --silent --location --proto '=https' --proto-redir '=https' \
		--retry 3 --max-time 90 "https://github.com/tigrisdata/tigrisfs/commit/${change}.diff" -o upstream.diff
	cd source
	go mod download
	git diff --quiet HEAD -- go.mod go.sum
	exit 0
fi
test "${1-}" = build
test ! -e output
root="${PWD}"
work="$(mktemp -d)"
trap 'rm -rf -- "${work}"' EXIT
git -C source archive "${commit}" | tar -C "${work}" -xf -
cd "${work}"
bash "${recipe}/apply.sh" "${root}/upstream.diff"
formatted="$(gofmt -l "${recipe}/wire_test.go")"
test -z "${formatted}"
cp "${recipe}/wire_test.go" core/cfg/lustret_wire_test.go

# Pass only the compiler locations and caches to the offline tests. The
# builder also disables networking outside the test's loopback interface.
cache="${GOCACHE:-${work}/cache}"
modules="$(go env GOMODCACHE)"
goroot="$(go env GOROOT)"
mkdir home
processors="$(nproc)"
guest_go() {
	env -i PATH="${PATH}" HOME="${work}/home" GOENV=off GOTOOLCHAIN=local GOWORK=off \
		GOROOT="${goroot}" GOCACHE="${cache}" GOMODCACHE="${modules}" \
		GOMAXPROCS="${GOMAXPROCS:-${processors}}" CGO_ENABLED=0 GOOS=linux GOARCH=amd64 GOAMD64=v1 \
		GOPROXY=off AWS_EC2_METADATA_DISABLED=true go "$@"
}
guest_go mod verify
guest_go test -trimpath -mod=readonly -count=1 -timeout=120s -v \
	-run '^(TestS3No100Continue|TestLustretWire)$' ./core/cfg | tee test.log
# A filter matching no tests still returns success. Check the named cases too.
for name in TestS3No100Continue{,/default,/disabled,/explicit_false} TestLustretWire{,/small,/default,/opt-in,/multipart}; do
	if ! grep -Fq -- "--- PASS: ${name} (" test.log; then
		echo "Missing TigrisFS test result for ${name}" >&2
		exit 1
	fi
done

version="${tag#v}-lustret.${change:0:7}"
mkdir bin
guest_go build -trimpath -buildvcs=false -mod=readonly \
	-ldflags "-s -w -X github.com/tigrisdata/tigrisfs/core/cfg.Version=${version}" \
	-o bin/tigrisfs .
actual="$(env -i HOME="${work}/home" ./bin/tigrisfs --version 2>&1)"
test "${actual}" = "tigrisfs version ${version}"
printf '%s\n' "${actual}" >bin/version

# Preserve licenses for the actual replacements selected by upstream go.mod.
install -d bin/licenses
install -m 0444 LICENSE LICENSE.geesefs AUTHORS bin/licenses/
install -m 0444 "${goroot}/LICENSE" bin/licenses/LICENSE.go
printf 'TigrisFS %s at %s\nApplied TigrisFS change %s to core/cfg for Lustret.\n' \
	"${tag}" "${commit}" "${change}" >bin/licenses/CHANGES
template='{{with .Module}}{{if not .Main}}{{if .Replace}}{{.Replace.Path}}@{{.Replace.Version}} {{.Replace.Dir}}{{else}}{{.Path}}@{{.Version}} {{.Dir}}{{end}}{{end}}{{end}}'
guest_go list -mod=readonly -deps -f "${template}" . | LC_ALL=C sort -u >modules.txt
shopt -s nullglob
while read -r module directory; do
	[[ -n ${module} ]] || continue
	licenses=("${directory}"/LICENSE*)
	((${#licenses[@]} > 0))
	install -D -m 0444 -t "bin/licenses/${module}" "${licenses[@]}" \
		"${directory}"/NOTICE* "${directory}"/PATENTS* "${directory}"/AUTHORS*
done <modules.txt
mv bin "${root}/output"
