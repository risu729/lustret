#!/bin/bash
set -euo pipefail
shopt -s inherit_errexit

# Keep browser execution and the signing key on a private temporary mount.
cd /tmp
install -d -o guest -g guest -m 0700 out
install -m 0444 /scripts/pack.sh /tmp/pack.sh
drop=(setpriv --clear-groups --bounding-set=-all --inh-caps=-all --ambient-caps=-all --no-new-privs)
as_guest=("${drop[@]}" --reuid guest --regid guest -- env HOME=/tmp/out)
"${as_guest[@]}" bash /tmp/pack.sh /checked

install -D -m 0555 /checked/browse /opt/lustret/browse
install -m 0555 /supervisor /pateat /role /opt/lustret/
install -m 0555 /report /opt/lustret/files
# Without the right to read its file, nobody but root can read its environment,
# which has the passwords of the screen.
install -m 0111 /selkies/selkies /opt/lustret/selkies
install -D -m 0444 /selkies/LICENSE /usr/share/doc/selkies/LICENSE
# The runtime mounts the files of the task on the last two.
install -d -m 0755 /files /files/in /files/out
install -D -m 0444 /checked/LICENSE /usr/share/doc/browse/LICENSE
install -D -m 0444 /licenses /usr/share/doc/lustret/licenses
install -D -m 0555 /scripts/browse.sh /usr/local/bin/browse
install -m 0444 out/browse.crx out/extension.id /opt/lustret/
install -d -m 0755 /opt/google/chrome/extensions
install -m 0444 -t /opt/google/chrome/extensions out/*.json

install -m 0444 /scripts/bus.conf /opt/lustret/bus.conf
install -D -m 0444 /scripts/policies.json /etc/opt/chrome/policies/managed/lustret.json

# Keep the image's browse descriptor read-only. Chrome also scans this
# separate system directory, writable only to the package installer.
descriptors=/usr/share/google-chrome/extensions
packages=/var/lib/lustret/pateat
install -d -m 0755 /usr/share/google-chrome /var/lib/lustret
install -d -o installer -g installer -m 0755 "${descriptors}" "${packages}"
as_installer=("${drop[@]}" --reuid installer --regid installer --)
for directory in "${descriptors}" "${packages}"; do
	"${as_guest[@]}" test ! -w "${directory}"
	"${as_installer[@]}" test -w "${directory}"
done
"${as_installer[@]}" test ! -w /opt/google/chrome/extensions
"${as_installer[@]}" test ! -w /opt/lustret

# Exercise the actual UID, fixed paths and mode checks. Remove only this
# disposable pair in the same build step, before the layer is committed.
id=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
digest=$(printf x | sha256sum | cut -d' ' -f1)
pin=(1.0.0 "${id}" "${digest}" 1)
helper=("${as_installer[@]}" /opt/lustret/role pateat)
result=0
"${helper[@]}" check "${pin[@]}" || result=$?
test "${result}" = 3
printf x | "${helper[@]}" install "${pin[@]}"
"${helper[@]}" check "${pin[@]}"
"${as_guest[@]}" test -r "${descriptors}/${id}.json"
"${as_guest[@]}" test -r "${packages}/${digest}.crx"
rm -- "${descriptors}/${id}.json" "${packages}/${digest}.crx"

# Print the line that a server writes once it is ready, and stop the server.
first_line() {
	local line output server result=0
	# shellcheck disable=SC2312 # A server that fails writes no line.
	exec {output}< <(exec "${as_guest[@]}" "$@")
	server="$!"
	read -r -t 30 -u "${output}" line
	# A server that fails right after its line has ended by then, so kill fails.
	sleep 0.5
	kill "${server}"
	wait "${server}" || result="$?"
	# It ends by itself on the signal, or the signal ends it.
	((result == 0 || result == 143))
	printf '%s\n' "${line}"
}

# The display of the browser works for the guest under the number that Chrome and
# Selkies expect.
display="$(first_line /usr/bin/Xvfb :0 -displayfd 1 -screen 0 1920x1080x24 \
	-nolisten tcp -noreset)"
test "${display}" = 0

# So does the bus, with the address that every program expects. The supervisor
# creates the directory.
"${as_guest[@]}" mkdir -m 0700 /tmp/lustret-bus
address="$(first_line /usr/bin/dbus-daemon --config-file=/opt/lustret/bus.conf \
	--print-address=1 --nofork --nopidfile)"
test "${address%,guid=*}" = unix:path=/tmp/lustret-bus/socket

# The memory has a watcher of its own user, which ends with its input.
memory="$("${drop[@]}" --reuid 10004 --regid 10004 -- /opt/lustret/role memory </dev/null)"
[[ ${memory} =~ ^[0-9]+\ [0-9]+\ [0-9]+\ -?[0-9]+$ ]]
result=0
"${as_guest[@]}" /opt/lustret/role memory </dev/null || result=$?
test "${result}" = 2

# The role gate returns 2. The real supervisor returns 1 for a blocked
# profile. Make sure a guest reaches that refusal through the fixed path.
install -d -o guest -g guest -m 0700 /home/guest/profile
touch /home/guest/profile/SingletonLock
result=0
"${as_guest[@]}" /opt/lustret/role supervisor || result=$?
test "${result}" = 1
rm -- /home/guest/profile/SingletonLock
rmdir /home/guest/profile
result=0
"${as_installer[@]}" /opt/lustret/role supervisor || result=$?
test "${result}" = 2
# Without the mount there are no files to report.
result=0
"${as_guest[@]}" /opt/lustret/role files || result=$?
test "${result}" = 1
# Without a running supervisor there is no relay to talk to.
result=0
"${as_guest[@]}" /opt/lustret/role browse </dev/null || result=$?
test "${result}" = 2
result=0
"${as_guest[@]}" /opt/lustret/role pateat check "${pin[@]}" || result=$?
test "${result}" = 2

result=0
printf 'short\n' | "${as_guest[@]}" /opt/lustret/role desk || result=$?
test "${result}" = 2
"${as_guest[@]}" test ! -r /opt/lustret/selkies
version="$("${as_guest[@]}" /opt/lustret/selkies --version)"
expected="$(cat /selkies/version)"
test "${version%% (*}" = "selkies ${expected}"

version="$("${as_guest[@]}" /usr/local/bin/browse --version)"
expected="$(cat /checked/version)"
test "${version}" = "${expected}"
read -r _ deb </scripts/chrome.lock
chrome="$("${as_guest[@]}" /opt/google/chrome/chrome --version)"
test "${chrome% }" = "Google Chrome ${deb%-*}"

# Only the static executable and notices enter the browser image.
install -D -m 0555 /filesystem/tigrisfs /usr/local/bin/tigrisfs
cp -R /filesystem/licenses /usr/share/doc/tigrisfs
filesystem="$("${as_guest[@]}" /usr/local/bin/tigrisfs --version 2>&1)"
expected="$(cat /filesystem/version)"
test "${filesystem}" = "${expected}"
