#!/bin/bash
set -euo pipefail
umask 077
[[ ${EUID} != 0 && ${PWD} == /work ]]
case $1 in
probe) binds=() ;;
browser) binds=(--ro-bind /work/supervisor /opt/lustret/supervisor) ;;
*) exit 2 ;;
esac
network=$(readlink /proc/self/ns/net)
exec /usr/bin/bwrap --unshare-net --unshare-user --unshare-pid --unshare-uts --unshare-ipc \
	--clearenv --new-session --die-with-parent --proc /proc --dev /dev \
	--ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
	--ro-bind /etc/fonts /etc/fonts --ro-bind /etc/ld.so.cache /etc/ld.so.cache \
	--ro-bind /opt/google/chrome /opt/google/chrome "${binds[@]}" \
	--tmpfs /dev/shm --tmpfs /tmp --tmpfs /run --tmpfs /etc/opt --tmpfs /opt/google/chrome/extensions \
	--bind /work/live /home/guest --perms 0700 --tmpfs /work \
	--tmpfs /trial --ro-bind /trial/trial.py /trial/trial.py --ro-bind /trial/boot.py /trial/boot.py \
	--remount-ro /trial --chdir /work --setenv HOME /work --setenv PATH /usr/bin:/bin \
	--setenv LANG C.UTF-8 --setenv TRIAL_PARENT_NETWORK "${network}" \
	/usr/bin/python3 -BEs /trial/boot.py "$1"
