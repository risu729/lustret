#!/bin/bash
# Six local Chrome experiments, each in a fresh private network.
set -euo pipefail
umask 077

usage() {
	echo 'Usage: isolated.sh PLAYWRIGHT_DIR CHROME_DIR [all|smoke|pilot|proxy|udp|isolated-udp|rtc-guard|rtc-pref|alt-svc]' >&2
	exit 2
}
[[ ${EUID} != 0 && $# -ge 2 && $# -le 3 ]] || usage
playwright=$(realpath -e -- "$1")
core=$(realpath -e -- "${playwright}/../playwright-core")
chrome=$(realpath -e -- "$2")
[[ -f "${playwright}/package.json" && -f "${core}/package.json" && -x "${chrome}/chrome" ]] || usage
file=$(realpath -e -- "$0")
fixture=$(dirname -- "${file}")
node=$(command -v node)
node=$(realpath -e -- "${node}")
network=$(readlink /proc/self/ns/net)
group=$(id -g)
[[ ${group} != 0 ]] || usage

run_trial() {
	# The calling user maps to root only to configure this empty namespace.
	# Drop all capabilities and map back to the caller before executing Node.
	timeout -k 5s 240s env -i PATH=/usr/bin:/usr/sbin:/bin \
		unshare --user --map-root-user --net /bin/bash -euc '
            current=$(readlink /proc/self/ns/net)
            [[ -n $current && -n $1 && $current != "$1" ]]
            ip link set lo up
            case "$9" in
                pilot|proxy|udp) ;;
                *)
                    ip link add fixture0 type veth peer name fixture1
                    ip address add 192.0.2.1/24 dev fixture0
                    ip address add 192.0.2.2/24 dev fixture1
                    ip link set fixture0 up
                    ip link set fixture1 up
                    ;;
            esac
            default4=$(ip route show default)
            default6=$(ip -6 route show default)
            [[ -z $default4 && -z $default6 ]]
            exec bwrap --unshare-user --uid "$2" --gid "$3" --cap-drop ALL \
                --unshare-pid --unshare-ipc --unshare-uts --new-session --die-with-parent \
                --clearenv --proc /proc --dev /dev --tmpfs /dev/shm --tmpfs /tmp --tmpfs /run \
                --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
                --ro-bind /etc/fonts /etc/fonts --ro-bind /etc/ld.so.cache /etc/ld.so.cache \
                --ro-bind "$4" /node --ro-bind "$5" /job/fixtures --ro-bind "$6" /opt/chrome \
                --ro-bind "$7" /job/node_modules/playwright --ro-bind "$8" /job/node_modules/playwright-core \
                --perms 0700 --tmpfs /work --chdir /work --setenv HOME /work \
                --setenv PATH /usr/bin:/usr/sbin:/bin --setenv XDG_RUNTIME_DIR /work --setenv LANG C.UTF-8 \
                --setenv TRIAL_PARENT_NETWORK "$1" /node /job/fixtures/run.mjs "$9" "${10}"
        ' egress "${network}" "${UID}" "${group}" "${node}" "${fixture}" "${chrome}" "${playwright}" "${core}" "$1" "$2" </dev/null
}

case "${3:-all}" in
all | smoke)
	for mode in proxy udp isolated-udp rtc-guard rtc-pref alt-svc; do
		run_trial "${mode}" "${3:-all}"
	done
	;;
pilot | proxy | udp | isolated-udp | rtc-guard | rtc-pref | alt-svc)
	run_trial "$3" all
	;;
*) usage ;;
esac
