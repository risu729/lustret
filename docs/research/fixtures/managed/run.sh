#!/bin/bash
# Offline Linux test with nested, non-root user namespaces.
set -euo pipefail
umask 077
if [[ ${EUID} == 0 || $# != 1 && $# != 2 ]]; then
	echo 'Usage: run.sh CHROME_DIR [check]' >&2
	exit 2
fi
[[ $# == 1 || $2 == check ]] || exit 2
script=$(realpath -e -- "$0")
here=$(dirname -- "${script}")
root=$(realpath -e -- "${here}/../../../..")
chrome=$(realpath -e -- "$1")
target=${CARGO_TARGET_DIR:-${root}/guest/supervisor/target}
cargo build --release --locked --manifest-path "${root}/guest/supervisor/Cargo.toml" --target-dir "${target}"
network=$(readlink /proc/self/ns/net)
cpu=${TRIAL_CPU:-$(/usr/bin/python3 -BEs -c 'import os; print(min(os.sched_getaffinity(0)))')}
[[ -d "${chrome}/extensions" && -x "${chrome}/chrome" && ${cpu} =~ ^[0-9]+$ ]]
exec nice -n 15 taskset -c "${cpu}" timeout -k 6s 480s bwrap --cap-drop ALL \
	--unshare-net --unshare-user --unshare-pid --unshare-ipc --unshare-uts \
	--new-session --die-with-parent --clearenv --proc /proc --dev /dev \
	--ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
	--ro-bind /etc/fonts /etc/fonts --ro-bind /etc/ld.so.cache /etc/ld.so.cache \
	--ro-bind "${chrome}" /opt/google/chrome --tmpfs /opt/google/chrome/extensions \
	--tmpfs /dev/shm --tmpfs /tmp --tmpfs /run --tmpfs /etc/opt --perms 0700 --tmpfs /work \
	--tmpfs /trial --ro-bind "${root}/docs/research/fixtures/delivery/trial.py" /trial/trial.py \
	--ro-bind "${here}/controller.py" /trial/controller.py --ro-bind "${here}/entry.py" /trial/entry.py \
	--ro-bind "${here}/child.sh" /trial/child.sh --ro-bind "${here}/synthetic.py" /trial/synthetic.py \
	--ro-bind "${root}/guest/chrome.lock" /trial/chrome.lock \
	--ro-bind "${target}/release/pateat" /trial/built/pateat --ro-bind "${target}/release/role" /trial/built/role \
	--remount-ro /trial --chdir /work --setenv HOME /work --setenv PATH /usr/bin:/bin \
	--setenv LANG C.UTF-8 --setenv XDG_RUNTIME_DIR /work --setenv TRIAL_PARENT_NETWORK "${network}" \
	/usr/bin/python3 -BEs /trial/controller.py "${2:-run}" </dev/null
