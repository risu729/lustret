#!/bin/bash
# Run one local experiment in a new network namespace and a temporary filesystem.
set -euo pipefail
umask 077

usage() {
	echo 'Usage: isolated.sh CHROME_DIR EXPERIMENT [BROWSE_DIR [SDK_DIR]]' >&2
	exit 2
}
[[ ${EUID} != 0 && $# -ge 2 ]] || usage
chrome=$(realpath -e -- "$1")
[[ -x "${chrome}/chrome" && -d "${chrome}/extensions" ]] || usage
script=$(realpath -e -- "$0")
fixture=$(dirname -- "${script}")
# The test of the browser image uses these two as well.
shared=$(realpath -e -- "${fixture}/../../../../guest/trial")
extra=()
bound=75s
driver=(/usr/bin/python3 -BEs /trial/trial.py "$2")
case "$2" in
http-normal | http-timeout | http-disconnect | http-restart)
	[[ $# == 4 ]] || usage
	node=$(node -p 'process.execPath')
	node=$(realpath -e -- "${node}")
	modules=$(realpath -e -- "$4/node_modules")
	extra=(--ro-bind "${node}" /node --ro-bind "${modules}" /node_modules)
	if [[ $2 == http-restart ]]; then
		runtime=$(realpath -e -- "${fixture}/../../../../runtime")
		extra+=(--ro-bind "${runtime}/migrations.ts" /runtime/migrations.ts)
		extra+=(--ro-bind "${runtime}/operations.ts" /runtime/operations.ts)
		extra+=(--ro-bind "${runtime}/refusal.ts" /runtime/refusal.ts)
		extra+=(--ro-bind "${runtime}/task-tables.ts" /runtime/task-tables.ts)
		extra+=(--ro-bind "${runtime}/test-storage.ts" /runtime/test-storage.ts)
	fi
	driver=(/node /controls/http-trial.mjs "${2#http-}")
	;;
pair | mcp | mcp-plain | blob | attachment | attribute | trace-attachment | trace-attribute | click[123] | short[123] | unpaced[123])
	[[ $# == 3 ]] || usage
	;;
rotate | probe | passive | reload | cookies | storage) [[ $# == 2 ]] || usage ;;
*) usage ;;
esac
if [[ $# -ge 3 ]]; then
	browse=$(realpath -e -- "$3")
	[[ -x "${browse}/browse" && -f "${browse}/extension/manifest.json" ]] || usage
	extra+=(--ro-bind "${browse}/browse" /browse --ro-bind "${browse}/extension" /extension)
fi

case "$2" in
pair | rotate | probe | passive | reload) ;;
*)
	extra+=(--ro-bind "${fixture}/../browser-controls" /controls)
	bound=95s
	;;
esac

scripts=()
for file in "${fixture}"/*.py "${shared}"/*.py; do
	scripts+=(--ro-bind "${file}" "/trial/${file##*/}")
done
network=$(readlink /proc/self/ns/net)
exec timeout -k 5s "${bound}" bwrap \
	--unshare-net --unshare-user --unshare-pid --unshare-ipc --unshare-uts \
	--new-session --die-with-parent --clearenv --proc /proc --dev /dev \
	--ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
	--ro-bind /etc/fonts /etc/fonts --ro-bind /etc/ld.so.cache /etc/ld.so.cache \
	--tmpfs /trial "${scripts[@]}" --remount-ro /trial \
	--ro-bind "${chrome}" /opt/google/chrome "${extra[@]}" \
	--tmpfs /dev/shm --tmpfs /tmp --tmpfs /run --tmpfs /etc/opt \
	--tmpfs /opt/google/chrome/extensions --perms 0700 --tmpfs /work \
	--chdir /work --setenv HOME /work --setenv PATH /usr/bin:/bin \
	--setenv LANG C.UTF-8 --setenv XDG_RUNTIME_DIR /work \
	--setenv TRIAL_PARENT_NETWORK "${network}" "${driver[@]}" </dev/null
