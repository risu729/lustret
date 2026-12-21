#!/bin/bash
# Only invoke with a private tmpfs for /tmp and an empty output directory.
set -euo pipefail
umask 077
work="$(mktemp -d /tmp/browse.XXXXXXXXXX)"
trap 'rm -rf -- "${work}"' EXIT
test "${EUID}" -ne 0
mount="$(stat -f --format=%T /tmp)"
test "${mount}" = tmpfs
cp -R "${1}/extension" "${work}/"
export HOME="${work}"
timeout 30 /opt/google/chrome/chrome --headless --no-first-run \
	--user-data-dir="${work}/profile" --pack-extension="${work}/extension"

# Chrome maps the high 128 bits of the SPKI digest to the letters a through p.
id="$(openssl pkey -in "${work}/extension.pem" -pubout -outform DER |
	sha256sum | cut -c 1-32 | tr '0123456789abcdef' 'abcdefghijklmnop')"
rm -- "${work}/extension.pem"
[[ ${id} =~ ^[a-p]{32}$ ]]
magic="$(od -An -tx1 -N8 "${work}/extension.crx" | tr -d ' \n')"
test "${magic}" = 4372323403000000

version="$(cat "${1}/version")"
[[ ${version} =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
install -m 0644 "${work}/extension.crx" out/browse.crx
printf '%s\n' "${id}" >out/extension.id
printf '{"external_crx":"/opt/lustret/browse.crx","external_version":"%s"}\n' \
	"${version}" >"out/${id}.json"
