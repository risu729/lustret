#!/bin/bash
set -euo pipefail
shopt -s inherit_errexit

# The build mounts both scripts read-only at the filesystem root.
# shellcheck source=guest/debian.sh
source /debian.sh
refresh_debian /debian-ca.crt
change_debian_packages --with-new-pkgs upgrade
printf '%s\n' 'repo_add_once="false"' 'repo_reenable_on_distupgrade="false"' >/etc/default/google-chrome
change_debian_packages install /deb/chrome.deb dbus-daemon fonts-noto-cjk \
	fonts-noto-color-emoji openssl xvfb
rm -f /etc/cron.daily/google-chrome
test ! -e /etc/apt/sources.list.d/google-chrome.sources
select_debian_ca
status="$(debian_status)"
test "${status}" = current
rm -rf /var/lib/apt/lists/*
