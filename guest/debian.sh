# shellcheck shell=bash
# Sourced with errexit, nounset and pipefail by the Docker build and probe.
# Only install-debian.sh runs commands that change the installed package set.

select_debian_ca() {
	debian_ca="${1-/etc/ssl/certs/ca-certificates.crt}"
	if [[ ! -f ${debian_ca} || ! -r ${debian_ca} || ! -s ${debian_ca} ]]; then
		echo "Expected a readable, nonempty CA bundle" >&2
		return 1
	fi
}

debian_apt() {
	apt-get -o "Dir::Etc::sourcelist=${debian_work}/debian.sources" \
		-o Dir::Etc::sourceparts=- -o "Dir::State::lists=${debian_work}/lists" \
		-o Dir::Cache::pkgcache= -o Dir::Cache::srcpkgcache= \
		-o "Acquire::https::CAInfo=${debian_ca}" \
		-o Acquire::https::Verify-Peer=true -o Acquire::https::Verify-Host=true \
		-o Acquire::Languages=none -o Acquire::Check-Date=true \
		-o Acquire::Check-Valid-Until=true "$@"
}

refresh_debian() {
	local arch indexes
	export LC_ALL=C
	select_debian_ca "$@"
	arch="$(dpkg --print-architecture)"
	[[ ${arch} == amd64 ]]
	debian_work="$(mktemp -d)"
	trap 'rm -rf -- "${debian_work}"' EXIT
	# The build runs as root and APT drops privileges for the download.
	chmod 0755 "${debian_work}"
	mkdir -m 0755 "${debian_work}/lists"
	cat >"${debian_work}/debian.sources" <<'SOURCES'
Types: deb
URIs: https://deb.debian.org/debian
Suites: trixie trixie-updates
Components: main
Architectures: amd64
Signed-By: /usr/share/keyrings/debian-archive-keyring.gpg

Types: deb
URIs: https://deb.debian.org/debian-security
Suites: trixie-security
Components: main
Architectures: amd64
Signed-By: /usr/share/keyrings/debian-archive-keyring.gpg
SOURCES
	chmod 0644 "${debian_work}/debian.sources"
	debian_apt update --error-on=any >&2
	# Even an empty set of package lists can produce a successful empty plan.
	# shellcheck disable=SC2016 # APT expands its own format variables.
	indexes="$(debian_apt indextargets --format '$(CODENAME) $(TRUSTED)' \
		'Identifier: Packages' 'Architecture: amd64' 'Component: main' 'Origin: Debian')"
	indexes="$(sort -u <<<"${indexes}")"
	if [[ ${indexes} != $'trixie yes\ntrixie-security yes\ntrixie-updates yes' ]]; then
		echo "Expected all three authenticated Debian package indexes" >&2
		return 1
	fi
}

# APT gives up on a file, whatever Acquire::Retries says, if the connection
# breaks right after its last byte. Another run fetches only what is missing.
change_debian_packages() {
	local options=(-y --no-remove --no-install-recommends) pause
	for pause in 5 15; do
		if debian_apt "${options[@]}" --download-only "$@"; then break; fi
		sleep "${pause}"
	done
	debian_apt "${options[@]}" "$@"
}

debian_status() {
	local installed plan line summary="" installs=0
	installed="$(dpkg-query -W -f='${db:Status-Status}\n' apt dbus-daemon fonts-noto-cjk \
		fonts-noto-color-emoji google-chrome-stable openssl xvfb)" || return 1
	[[ ${installed} == $'installed\ninstalled\ninstalled\ninstalled\ninstalled\ninstalled\ninstalled' ]] || return 1
	plan="$(debian_apt --simulate --no-remove --no-install-recommends --with-new-pkgs upgrade)" || return 1
	while IFS= read -r line; do
		case "${line}" in
		'Inst '*) ((++installs)) ;;
		'Remv '* | 'Purg '* | *' not fully installed or removed.'*) return 1 ;;
		*' upgraded, '*)
			[[ -z ${summary} ]] || return 1
			summary="${line}"
			;;
		*) ;;
		esac
	done <<<"${plan}"
	local expected='^([0-9]+) upgraded, ([0-9]+) newly installed, 0 to remove and 0 not upgraded\.$'
	if ! [[ ${summary} =~ ${expected} ]] || ((installs != BASH_REMATCH[1] + BASH_REMATCH[2])); then
		echo "Incomplete or unsupported APT upgrade plan" >&2
		return 1
	fi
	if ((installs)); then
		echo updates
	else
		echo current
	fi
}
