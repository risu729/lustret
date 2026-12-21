#!/bin/bash
# Run from this checkout with mise exec. No account or package installation needed.
set -euo pipefail
umask 077
if [[ ${EUID} == 0 || $# != 1 ]]; then
	echo "Usage: mise exec -- bash docs/research/fixtures/assets/run.sh NODE_MODULES" >&2
	exit 2
fi
script="$(realpath -e -- "$0")"
fixture="$(dirname -- "${script}")"
root="$(realpath -e -- "${fixture}/../../../..")"
modules="$(realpath -e -- "$1")"
node="$(command -v node)"
node="$(realpath -e -- "${node}")"
[[ -x ${node} && -x ${modules}/workerd/bin/workerd && -r ${modules}/miniflare/package.json ]]
network="$(readlink /proc/self/ns/net)"
# No fallback to a host network or a persistent asset directory.
timeout -k 5s 120s bwrap \
	--unshare-net --unshare-pid --unshare-user --unshare-uts --unshare-ipc \
	--clearenv --new-session --die-with-parent --proc /proc --dev /dev \
	--ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
	--ro-bind /etc/ld.so.cache /etc/ld.so.cache --file 3 /etc/hosts \
	--ro-bind /usr/share/ca-certificates/mozilla/ISRG_Root_X1.crt /etc/ssl/certs/ca-certificates.crt \
	--ro-bind "${node}" /node --ro-bind "${modules}" /node_modules \
	--ro-bind "${root}/runtime/managed-package.mjs" /runtime/managed-package.mjs \
	--ro-bind "${root}/runtime/guest.mjs" /runtime/guest.mjs \
	--ro-bind "${root}/managed/receipt.mjs" /managed/receipt.mjs \
	--ro-bind "${fixture}/probe.mjs" /probe.mjs --ro-bind "${fixture}/worker.mjs" /worker.mjs \
	--tmpfs /dev/shm --tmpfs /tmp --tmpfs /run --perms 0700 --tmpfs /work \
	--chdir /work --setenv HOME /work --setenv PATH /usr/bin:/bin --setenv LANG C.UTF-8 \
	--setenv TRIAL_PARENT_NETWORK "${network}" /node /probe.mjs \
	3<<<'127.0.0.1 localhost' </dev/null 2>/dev/null | sed -n '/^{"node":/p; /^{"date":/p; /^{"exercises":/p'
