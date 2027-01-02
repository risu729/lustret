#!/bin/bash
set -euo pipefail
umask 077
# The outer sandbox owns the simulated snapshot store. Each launch has its
# own inner sandbox with the active home as its only shared writable mount.
if [[ ${EUID} == 0 || $# != 1 && $# != 2 ]]; then
	echo 'Usage: run.sh CHROME_DIR [check]' >&2
	exit 2
fi
[[ $# == 1 || $2 == check ]] || exit 2
script=$(realpath -e -- "$0")
here=$(dirname -- "${script}")
sourceRoot=$(realpath -e -- "${here}/../../../..")
chrome=$(realpath -e -- "$1")
goroot=$(GOTOOLCHAIN=local go env GOROOT)
node=$(node -p 'process.execPath')
[[ -d "${chrome}/extensions" ]]
test -x "${chrome}/chrome"
test -x "${goroot}/bin/go"
test -x "${node}"
network=$(readlink /proc/self/ns/net)
pids=$(readlink /proc/self/ns/pid)
files=()
for name in temporary-task operations refusal unnamed; do
	files+=(--ro-bind "${sourceRoot}/runtime/${name}.ts" "/trial/${name}.ts")
done
files+=(--ro-bind "${sourceRoot}/runtime/test-storage.mjs" /trial/test-storage.mjs)
exec timeout -k 8s 240s bwrap \
	--unshare-net --unshare-user --unshare-pid --unshare-uts --unshare-ipc \
	--clearenv --new-session --die-with-parent --proc /proc --dev /dev \
	--ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
	--ro-bind /etc/fonts /etc/fonts --ro-bind /etc/ld.so.cache /etc/ld.so.cache \
	--ro-bind "${chrome}" /opt/google/chrome --ro-bind "${goroot}" /opt/go --ro-bind "${node}" /opt/node \
	--tmpfs /dev/shm --tmpfs /tmp --tmpfs /run --tmpfs /etc/opt --tmpfs /opt/google/chrome/extensions \
	--perms 0700 --tmpfs /home/guest --perms 0700 --tmpfs /work \
	--tmpfs /trial --ro-bind "${sourceRoot}/guest/trial/trial.py" /trial/trial.py \
	--ro-bind "${sourceRoot}/guest/chrome.lock" /trial/chrome.lock \
	--ro-bind "${sourceRoot}/guest/supervisor/go.mod" /trial/go/go.mod \
	--ro-bind "${sourceRoot}/guest/supervisor/main.go" /trial/go/main.go \
	"${files[@]}" --ro-bind "${here}/control.mjs" /trial/control.mjs \
	--ro-bind "${here}/guest.sh" /trial/guest.sh --ro-bind "${here}/boot.py" /trial/boot.py \
	--remount-ro /trial --chdir /work --setenv HOME /work --setenv PATH /usr/bin:/bin \
	--setenv LANG C.UTF-8 --setenv TRIAL_PARENT_PIDS "${pids}" --setenv TRIAL_PARENT_NETWORK "${network}" \
	/usr/bin/python3 -BEs /trial/boot.py "${2:-run}" </dev/null
