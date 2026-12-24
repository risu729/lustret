#!/bin/bash
# Run Chrome, the synthetic sites and the proxy in a new network namespace.
set -euo pipefail
umask 077
if [[ ${EUID} == 0 || $# != 2 ]]; then
	echo 'Usage: run.sh CHROME_DIR AIOQUIC_DIR' >&2
	exit 2
fi
script=$(realpath -e -- "$0")
here=$(dirname -- "${script}")
chrome=$(realpath -e -- "$1")
aioquic=$(realpath -e -- "$2")
[[ -x "${chrome}/chrome" && -d "${aioquic}/aioquic" ]]
node=$(node -p 'process.execPath')
# Chrome treats loopback specially, so give the sites a virtual link. Its two
# addresses exist only in this namespace.
# shellcheck disable=SC2016 # The inner shell expands its arguments.
network='set -e
ip link set lo up
ip link add site type veth peer name peer
ip link set peer up
ip address add 10.77.0.1/24 dev site
ip address add 10.77.0.9/24 dev site
ip link set site up
ip route add default dev site
echo 0 >/proc/sys/net/ipv4/ip_unprivileged_port_start
exec "$@"'
exec timeout -k 5s 150s unshare --user --map-root-user --net /bin/bash -c "${network}" network \
	bwrap --unshare-user --uid 1000 --gid 1000 --unshare-pid --unshare-uts --unshare-ipc \
	--clearenv --new-session --die-with-parent --proc /proc --dev /dev \
	--ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
	--ro-bind /etc/fonts /etc/fonts --ro-bind /etc/ld.so.cache /etc/ld.so.cache \
	--ro-bind /etc/ssl/openssl.cnf /etc/ssl/openssl.cnf \
	--ro-bind "${here}/resolv.conf" /etc/resolv.conf --tmpfs /etc/opt \
	--ro-bind "${chrome}" /opt/google/chrome --ro-bind "${node}" /opt/node \
	--ro-bind "${aioquic}" /aioquic --tmpfs /trial \
	--ro-bind "${here}/server.py" /trial/server.py --ro-bind "${here}/probe.mjs" /trial/probe.mjs --ro-bind "${here}/../chrome.mjs" /trial/chrome.mjs --remount-ro /trial \
	--tmpfs /dev/shm --tmpfs /tmp --perms 0700 --tmpfs /work \
	--chdir /work --setenv HOME /work --setenv PATH /usr/bin:/bin --setenv LANG C.UTF-8 \
	/opt/node /trial/probe.mjs </dev/null
