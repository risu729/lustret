#!/bin/bash
# Run in the disposable download stage. Only the checked program goes to the
# stage that builds the supervisor.
set -euo pipefail

pin="$(cat cargo-about.lock)"
[[ ${pin} =~ ^EmbarkStudios/cargo-about\ ([0-9]+\.[0-9]+\.[0-9]+)\ ([a-f0-9]{64})$ ]]
name="cargo-about-${BASH_REMATCH[1]}-x86_64-unknown-linux-musl"
digest="${BASH_REMATCH[2]}"
curl --fail --silent --show-error --location --retry 3 --max-time 90 --proto =https --proto-redir =https \
	"https://github.com/EmbarkStudios/cargo-about/releases/download/${BASH_REMATCH[1]}/${name}.tar.gz" -o cargo-about.tar.gz
sha256sum --check --status <<<"${digest}  cargo-about.tar.gz"
tar -xOzf cargo-about.tar.gz "${name}/cargo-about" >cargo-about
