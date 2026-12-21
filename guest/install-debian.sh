#!/bin/bash
set -euo pipefail
shopt -s inherit_errexit

# The build mounts both scripts read-only at the filesystem root.
# shellcheck source=guest/debian.sh
source /debian.sh
refresh_debian /debian-ca.crt
debian_apt -y --no-remove --no-install-recommends --with-new-pkgs upgrade
printf '%s\n' 'repo_add_once="false"' 'repo_reenable_on_distupgrade="false"' >/etc/default/google-chrome
debian_apt -y --no-remove --no-install-recommends install /deb/chrome.deb fonts-noto-cjk openssl
rm -f /etc/cron.daily/google-chrome
test ! -e /etc/apt/sources.list.d/google-chrome.sources
select_debian_ca
status="$(debian_status)"
test "${status}" = current
rm -rf /var/lib/apt/lists/*
