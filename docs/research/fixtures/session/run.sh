#!/bin/bash
# Drive real Chrome and browse through the task session in one sandbox.
set -euo pipefail
umask 077
trial=${3:-control}
if [[ ${EUID} == 0 || $# -lt 2 || $# -gt 3 || ! ${trial} =~ ^(control|sharing)$ ]]; then
	echo 'Usage: run.sh CHROME_DIR BROWSE_DIR [control|sharing]' >&2
	exit 2
fi
script=$(realpath -e -- "$0")
here=$(dirname -- "${script}")
root=$(realpath -e -- "${here}/../../../..")
chrome=$(realpath -e -- "$1")
browse=$(realpath -e -- "$2")
[[ -x "${chrome}/chrome" && -d "${chrome}/extensions" ]]
[[ -x "${browse}/browse" && -f "${browse}/extension/manifest.json" ]]
# Built here, because the sandbox has no network for the crates.
target=${CARGO_TARGET_DIR:-${root}/guest/supervisor/target}
cargo build --release --locked --manifest-path "${root}/guest/supervisor/Cargo.toml" --target-dir "${target}"
node=$(node -p 'process.execPath')
network=$(readlink /proc/self/ns/net)
files=()
for name in accounts browser-run browsers browsers-tables container desk execution files guest limits memory migrations move networks operations owner-control owner-view refusal screen script session site sync takeover task-browser task-records task-tables temporary-task transfers unnamed; do
	files+=(--ro-bind "${root}/runtime/${name}.ts" "/trial/${name}.ts")
done
files+=(--ro-bind "${root}/runtime/test-storage.ts" /trial/test-storage.ts)
exec timeout -k 8s 240s bwrap \
	--unshare-net --unshare-user --unshare-pid --unshare-uts --unshare-ipc \
	--clearenv --new-session --die-with-parent --proc /proc --dev /dev \
	--ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
	--ro-bind /etc/fonts /etc/fonts --ro-bind /etc/ld.so.cache /etc/ld.so.cache \
	--ro-bind "${chrome}" /opt/google/chrome --ro-bind "${target}/release/supervisor" /built/supervisor --ro-bind "${target}/release/files" /built/files --ro-bind "${node}" /opt/node \
	--ro-bind "${browse}" /checked \
	--tmpfs /dev/shm --tmpfs /tmp --tmpfs /run --tmpfs /etc/opt --tmpfs /opt/google/chrome/extensions \
	--tmpfs /files --tmpfs /files/in --tmpfs /files/out --tmpfs /opt/lustret --perms 0700 --tmpfs /home/guest --perms 0700 --tmpfs /work \
	--tmpfs /trial "${files[@]}" --ro-bind "${root}/node_modules" /trial/node_modules \
	--ro-bind "${root}/mcp/log.ts" /mcp/log.ts --ro-bind "${root}/mcp/tools.ts" /mcp/tools.ts --ro-bind "${root}/node_modules" /mcp/node_modules --ro-bind "${here}/${trial}.mjs" /trial/control.mjs --ro-bind "${here}/stand-in.mjs" /trial/stand-in.mjs \
	--ro-bind "${here}/guest.sh" /trial/guest.sh --ro-bind "${root}/guest" /trial/guest --remount-ro /trial \
	--chdir /work --setenv HOME /work --setenv PATH /usr/bin:/bin \
	--setenv LANG C.UTF-8 --setenv TRIAL_PARENT_NETWORK "${network}" \
	/bin/bash /trial/guest.sh </dev/null
