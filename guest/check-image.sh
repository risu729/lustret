#!/bin/bash
# Inspect a local image without starting a container or pulling a tag.
set -euo pipefail
umask 077
if [[ ${EUID} == 0 || $# != 1 ]]; then
	echo "Run as an unprivileged user with one local image reference" >&2
	exit 2
fi
script="$(realpath -e -- "$0")"
guest="$(dirname -- "${script}")"
fixtures="${guest}/../docs/research/fixtures/delivery"
image="$(docker image inspect --format '{{.Id}} {{.Os}} {{.Architecture}} {{.Config.User}}' -- "$1")"
[[ ${image} =~ ^(sha256:[a-f0-9]{64})\ linux\ amd64\ 10001$ ]]
id="${BASH_REMATCH[1]}"
stage="$(mktemp -d)"
trap 'rm -rf -- "${stage}"' EXIT

docker image save "${id}" | python3 -BEs "${guest}/layers.py" "${stage}"

# Run just the packaged binaries. The host supplies Linux libraries.
network="$(readlink /proc/self/ns/net)"
timeout -k 5s 75s bwrap \
	--unshare-net --unshare-user --unshare-pid --unshare-ipc --unshare-uts \
	--new-session --die-with-parent --clearenv --proc /proc --dev /dev \
	--ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
	--ro-bind /etc/fonts /etc/fonts --ro-bind /etc/ld.so.cache /etc/ld.so.cache \
	--ro-bind "${stage}/opt/google/chrome" /opt/google/chrome \
	--ro-bind "${stage}/opt/google/chrome/extensions" /descriptors \
	--ro-bind "${stage}/opt/lustret" /opt/lustret \
	--ro-bind "${stage}/usr/local/bin/browse" /browse \
	--tmpfs /dev/shm --tmpfs /tmp --tmpfs /run --tmpfs /etc/opt \
	--tmpfs /opt/google/chrome/extensions --perms 0700 --tmpfs /work \
	--tmpfs /trial --ro-bind "${fixtures}/trial.py" /trial/trial.py \
	--ro-bind "${fixtures}/pair.py" /trial/pair.py \
	--ro-bind "${guest}/installed.py" /trial/installed.py \
	--ro-bind "${guest}/chrome.lock" /trial/chrome.lock \
	--ro-bind "${guest}/browse.lock" /trial/browse.lock --remount-ro /trial \
	--chdir /work --setenv HOME /work --setenv PATH /usr/bin:/bin \
	--setenv LANG C.UTF-8 --setenv XDG_RUNTIME_DIR /work \
	--setenv TRIAL_PARENT_NETWORK "${network}" /usr/bin/python3 -BEs /trial/installed.py </dev/null
