#!/bin/bash
# Run in the disposable download stage. Only the verified .deb crosses into
# the image that installs Chrome's dependencies from Debian.
set -euo pipefail

pin="$(cat chrome.lock)"
[[ ${pin} =~ ^google-chrome-stable\ ([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+-[0-9]+)$ ]]
version="${BASH_REMATCH[1]}"
architecture="$(dpkg --print-architecture)"
test "${architecture}" = amd64

curl --fail --silent --show-error --retry 3 --max-time 60 \
	https://dl.google.com/linux/linux_signing_key.pub -o google.asc
gpg --batch --dearmor --output /etc/apt/keyrings/google.gpg google.asc
cat >/tmp/chrome.sources <<'SOURCES'
Types: deb
URIs: https://dl.google.com/linux/chrome/deb/
Suites: stable
Components: main
Architectures: amd64
Signed-By: /etc/apt/keyrings/google.gpg EB4C1BFD4F042F6DDDCCEC917721F63BD38B4796
SOURCES

# An isolated source list also prevents Google from supplying OS packages.
sources=(-o Dir::Etc::sourcelist=/tmp/chrome.sources -o Dir::Etc::sourceparts=-)
apt-get "${sources[@]}" update --error-on=any
install -d -o _apt -m 0755 /deb
cd /deb
apt-get "${sources[@]}" download "google-chrome-stable:amd64=${version}"
mv "google-chrome-stable_${version}_amd64.deb" chrome.deb
package="$(dpkg-deb --field chrome.deb Package)"
test "${package}" = google-chrome-stable
actual="$(dpkg-deb --field chrome.deb Version)"
test "${actual}" = "${version}"
arch="$(dpkg-deb --field chrome.deb Architecture)"
test "${arch}" = amd64
