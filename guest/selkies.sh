#!/bin/bash
# Run in the disposable download stage. Only the checked program and its license
# notice cross into the browser image.
set -euo pipefail

pin="$(cat selkies.lock)"
[[ ${pin} =~ ^selkies-project/selkies\ ([0-9]+\.[0-9]+\.[0-9]+)\ ([a-f0-9]{64})$ ]]
version="${BASH_REMATCH[1]}"
digest="${BASH_REMATCH[2]}"
wheel="selkies-${version}-py3-none-manylinux_2_17_x86_64.whl"
curl --fail --silent --show-error --location --retry 3 --max-time 90 --proto =https --proto-redir =https \
	"https://github.com/selkies-project/selkies/releases/download/${version}/${wheel}" -o selkies.whl
sha256sum --check --status <<<"${digest}  selkies.whl"
unzip -p selkies.whl "selkies-${version}.data/scripts/selkies" >selkies
printf '%s\n' "${version}" >version
unzip -p selkies.whl "selkies-${version}.dist-info/licenses/LICENSE" >LICENSE
