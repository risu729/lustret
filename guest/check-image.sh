#!/bin/bash
# Inspect a local image without starting a container or pulling a tag.
set -euo pipefail
umask 077
if [[ ${EUID} == 0 || ($# != 1 && $# != 2) ]]; then
	echo "Run as an unprivileged user with one local image reference" >&2
	exit 2
fi
if [[ $# == 2 && ($2 != --hosted || ${GITHUB_ACTIONS-} != true || ${RUNNER_ENVIRONMENT-} != github-hosted) ]]; then
	echo "The hosted test requires a GitHub-hosted runner" >&2
	exit 2
fi
if [[ ! -x /usr/bin/Xvfb ]]; then
	echo "The test needs Xvfb on the host" >&2
	exit 2
fi
script="$(realpath -e -- "$0")"
guest="$(dirname -- "${script}")"
fixtures="${guest}/../docs/research/fixtures/delivery"
image="$(docker image inspect --format '{{.Id}} {{.Os}} {{.Architecture}} {{.Config.User}}' -- "$1")"
[[ ${image} =~ ^(sha256:[a-f0-9]{64})\ linux\ amd64\ 10001$ ]]
id="${BASH_REMATCH[1]}"
stage="$(mktemp -d /tmp/lustret.XXXXXXXXXX)"
trap 'rm -rf -- "${stage}"' EXIT

docker image save "${id}" | python3 -BEs "${guest}/layers.py" "${stage}"

# Run just the packaged binaries. The host supplies Linux libraries.
network="$(readlink /proc/self/ns/net)"
if [[ $# == 2 ]]; then
	# The hosted runner disallows nesting the Chrome sandbox under bwrap.
	# systemd assembles the mounts and namespaces before switching to the
	# runner UID. Only the test, as the runner, executes repository code.
	group="$(id -g)"
	root="${stage}/root"
	mkdir -p "${stage}/trial" "${root}"/{usr,proc,sys,dev,etc/{fonts,opt},run,tmp,work,trial,descriptors,home/guest,opt/{google/chrome,lustret}}
	touch "${root}"/{browse,etc/ld.so.cache}
	for name in bin lib lib64; do
		ln -s "usr/${name}" "${root}/${name}"
	done
	cp "${fixtures}"/{trial,pair}.py "${guest}"/{installed.py,chrome.lock,browse.lock} "${stage}/trial/"
	# A ReadWritePaths entry at the same path would supersede the tmpfs.
	private="mode=0700,uid=${EUID},gid=${group}"
	sudo -n /usr/bin/systemd-run --wait --collect --pipe --service-type=exec \
		--uid="${EUID}" --gid="${group}" \
		-p RuntimeMaxSec=75s -p TimeoutStopSec=5s \
		-p NoNewPrivileges=yes -p CapabilityBoundingSet= \
		-p PrivatePIDs=yes -p PrivateIPC=yes -p PrivateNetwork=yes \
		-p PrivateDevices=yes -p ProtectHostname=yes -p ProtectSystem=strict \
		-p "RootDirectory=${root}" -p WorkingDirectory=/work \
		-p 'BindReadOnlyPaths=/usr /etc/fonts /etc/ld.so.cache' \
		-p "BindReadOnlyPaths=${stage}/opt/google/chrome:/opt/google/chrome" \
		-p "BindReadOnlyPaths=${stage}/opt/google/chrome/extensions:/descriptors" \
		-p "BindReadOnlyPaths=${stage}/opt/lustret:/opt/lustret" \
		-p "BindReadOnlyPaths=${stage}/usr/local/bin/browse:/browse" \
		-p "BindReadOnlyPaths=${stage}/trial:/trial" \
		-p "TemporaryFileSystem=/work:${private} /tmp:${private} /run:${private} /dev/shm:${private}" \
		-p "TemporaryFileSystem=/home/guest:${private}" \
		-p "TemporaryFileSystem=/etc/opt:${private} /opt/google/chrome/extensions:${private}" \
		-p 'InaccessiblePaths=-+/dev/hugepages -+/run/systemd/journal' \
		-- /usr/bin/env -i HOME=/work PATH=/usr/bin:/bin LANG=C.UTF-8 XDG_RUNTIME_DIR=/work \
		TRIAL_PARENT_NETWORK="${network}" /usr/bin/python3 -BEs /trial/installed.py </dev/null
	exit
fi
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
	--perms 0700 --tmpfs /home/guest \
	--tmpfs /trial --ro-bind "${fixtures}/trial.py" /trial/trial.py \
	--ro-bind "${fixtures}/pair.py" /trial/pair.py \
	--ro-bind "${guest}/installed.py" /trial/installed.py \
	--ro-bind "${guest}/chrome.lock" /trial/chrome.lock \
	--ro-bind "${guest}/browse.lock" /trial/browse.lock --remount-ro /trial \
	--chdir /work --setenv HOME /work --setenv PATH /usr/bin:/bin \
	--setenv LANG C.UTF-8 --setenv XDG_RUNTIME_DIR /work \
	--setenv TRIAL_PARENT_NETWORK "${network}" /usr/bin/python3 -BEs /trial/installed.py </dev/null
