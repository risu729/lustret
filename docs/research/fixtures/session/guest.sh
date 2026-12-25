#!/bin/bash
# Build and install the guest's own files as its image does. Runs in the sandbox.
set -euo pipefail
umask 022
network=$(readlink /proc/self/ns/net)
[[ ${network} != "${TRIAL_PARENT_NETWORK:?}" ]]
read -r _ release </trial/guest/browse.lock
read -r _ deb </trial/guest/chrome.lock
mkdir -p /work/input /work/out
cp -R /checked/extension /work/input/
version="${release%% *}"
if ! grep -q "\"version\": *\"${version#v}\"" /checked/extension/manifest.json; then
	echo "Use the browse release of guest/browse.lock, ${version}" >&2
	exit 1
fi
printf '%s\n' "${version#v}" >/work/input/version
(cd /work && bash /trial/guest/pack.sh /work/input)
install -m 0555 /checked/browse /opt/lustret/browse
install -m 0444 /work/out/browse.crx /work/out/extension.id /opt/lustret/
install -m 0444 -t /opt/google/chrome/extensions /work/out/*.json
install -D -m 0444 /trial/guest/policies.json /etc/opt/chrome/policies/managed/lustret.json
export CGO_ENABLED=0 GOTOOLCHAIN=local GOPROXY=off GOCACHE=/work/cache GOFLAGS=-buildvcs=false
cp -R /trial/guest/supervisor /work/source
cp -R /opt/vendor /work/source/vendor
if [[ ${TRIAL:?} == takeover ]]; then
	sed -i 's/"--remote-debugging-pipe",/& "--remote-debugging-port=9333",/' /work/source/main.go
	grep -q 9333 /work/source/main.go
fi
go -C /work/source build -ldflags "-X main.product=Chrome/${deb%-*}" -o /opt/lustret/supervisor .
go -C /work/source build -o /opt/lustret/files ./cmd/files
go -C /work/source build -o /opt/lustret/view ./cmd/view
mkdir /files/in
exec /opt/node /trial/control.mjs
