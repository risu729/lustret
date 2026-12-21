#!/bin/bash
set -euo pipefail
umask 077
[[ ${EUID} != 0 && ${PWD} == /work ]]
case $1 in
check | install | probe-helper)
	uid=10002
	mount=--bind
	extra=(--tmpfs /work --ro-bind /work/pateat /opt/lustret/pateat --ro-bind /work/role /opt/lustret/role)
	;;
browser | probe-browser)
	uid=10001
	mount=--ro-bind
	extra=(--bind /work/guest /work --ro-bind /trial/trial.py /trial/trial.py --ro-bind /trial/synthetic.py /trial/synthetic.py)
	;;
*) exit 2 ;;
esac
shares=()
for dir in fonts fontconfig locale mime X11 zoneinfo; do
	shares+=(--ro-bind "/usr/share/${dir}" "/usr/share/${dir}")
done
network=$(readlink /proc/self/ns/net)
exec /usr/bin/bwrap --cap-drop ALL --unshare-net --unshare-user --uid "${uid}" --gid "${uid}" --unshare-pid --unshare-ipc --unshare-uts \
	--new-session --die-with-parent --clearenv --proc /proc --dev /dev \
	--ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
	--tmpfs /usr/share "${shares[@]}" "${mount}" /work/registration /usr/share/google-chrome/extensions --remount-ro /usr/share \
	--ro-bind /etc/fonts /etc/fonts --ro-bind /etc/ld.so.cache /etc/ld.so.cache \
	--ro-bind /opt/google/chrome /opt/google/chrome --ro-bind /work/fixed /opt/google/chrome/extensions \
	--tmpfs /opt/lustret --ro-bind /work/browse.crx /opt/lustret/browse.crx \
	"${mount}" /work/packages /var/lib/lustret/pateat \
	--tmpfs /dev/shm --tmpfs /tmp --tmpfs /run --tmpfs /etc/opt \
	--tmpfs /trial --ro-bind /trial/entry.py /trial/entry.py "${extra[@]}" \
	--remount-ro /opt/lustret --remount-ro /trial --chdir /work \
	--setenv HOME /work --setenv PATH /usr/bin:/bin --setenv LANG C.UTF-8 --setenv XDG_RUNTIME_DIR /work \
	--setenv TRIAL_PARENT_NETWORK "${network}" /usr/bin/python3 -BEs /trial/entry.py "$@"
