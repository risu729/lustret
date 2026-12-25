FROM debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979 AS base
ARG DEBIAN_FRONTEND=noninteractive
RUN test "$(dpkg --print-architecture)" = amd64 \
    && useradd --create-home --uid 10001 --user-group --shell /usr/sbin/nologin guest \
    && test "$(id -g guest)" = 10001 \
    && useradd --no-create-home --uid 10002 --user-group --shell /usr/sbin/nologin installer \
    && test "$(id -g installer)" = 10002

FROM base AS download
# Both disposable child stages reuse these signed indexes. Select current
# Debian security fixes on each clean build. No lists reach the runtime.
# hadolint ignore=DL3008,DL3009
RUN apt-get update --error-on=any \
    && apt-get install -y --no-install-recommends ca-certificates curl

FROM download AS chrome-package
# Use the same current Debian index as the download tools.
# hadolint ignore=DL3008
RUN apt-get install -y --no-install-recommends gpg
WORKDIR /verify
COPY chrome.lock chrome.sh ./
RUN bash chrome.sh

FROM download AS browse-package
# Use the same current Debian index as the download tools.
# hadolint ignore=DL3008
RUN apt-get install -y --no-install-recommends nodejs unzip
WORKDIR /home/guest
COPY --chmod=0444 browse.lock browse.mjs prepare.mjs ./
USER 10001
RUN node prepare.mjs

FROM download AS selkies-package
# Use the same current Debian index as the download tools.
# hadolint ignore=DL3008
RUN apt-get install -y --no-install-recommends unzip
WORKDIR /home/guest
COPY --chmod=0444 selkies.lock selkies.sh ./
USER 10001
RUN bash selkies.sh

FROM scratch AS tigrisfs-input
COPY --chmod=0444 tigrisfs.lock /
COPY --chmod=0555 tigrisfs/apply.sh tigrisfs/build.sh tigrisfs/wire_test.go /tigrisfs/

FROM rust:1.100.1-slim-trixie@sha256:ad7ede69a91f2774ba938f9beeb7971568f056854f269b7be7b27cfb4d72062e AS supervisor
ENV HOME=/tmp/build CARGO_HOME=/tmp/build/cargo CARGO_TARGET_DIR=/tmp/build/target
USER nobody
RUN mkdir -m 0700 "$HOME"
WORKDIR /tmp/build/supervisor
COPY --chmod=0444 chrome.lock /tmp/build/
# Directories need the mode to be traversed.
COPY --chmod=0555 supervisor ./
RUN cargo fetch --locked --target x86_64-unknown-linux-gnu
RUN --network=none cargo test --frozen --release \
    && cargo build --frozen --release \
    && for notice in /tmp/build/cargo/registry/src/*/*/LICEN[CS]E*; do \
    printf '%s\n\n' "${notice#/tmp/build/cargo/registry/src/*/}" && cat "$notice" && echo; \
    done >/tmp/build/licenses

FROM golang:1.27.5-trixie@sha256:9e90ede802d84ae4c908cea5ebd9751386bd5c925d94e51c45b38844341e4e50 AS compiler
ENV HOME=/tmp/build GOPATH=/tmp/build/go
USER nobody
RUN mkdir -m 0700 "$HOME"
WORKDIR /tmp/build

FROM compiler AS tigrisfs
RUN --mount=type=bind,from=tigrisfs-input,target=/recipe \
    bash /recipe/tigrisfs/build.sh fetch
RUN --network=none --mount=type=bind,from=tigrisfs-input,target=/recipe \
    bash /recipe/tigrisfs/build.sh build

FROM base AS chrome
RUN --mount=type=bind,from=chrome-package,source=/deb,target=/deb \
    --mount=type=bind,from=download,source=/etc/ssl/certs/ca-certificates.crt,target=/debian-ca.crt \
    --mount=type=bind,source=debian.sh,target=/debian.sh \
    --mount=type=bind,source=install-debian.sh,target=/install-debian.sh \
    bash /install-debian.sh

FROM chrome AS browser
RUN --network=none --mount=type=tmpfs,target=/tmp \
    --mount=type=bind,target=/scripts \
    --mount=type=bind,from=browse-package,source=/home/guest,target=/checked \
    --mount=type=bind,from=selkies-package,source=/home/guest,target=/selkies \
    --mount=type=bind,from=supervisor,source=/tmp/build/target/release/supervisor,target=/supervisor \
    --mount=type=bind,from=supervisor,source=/tmp/build/target/release/pateat,target=/pateat \
    --mount=type=bind,from=supervisor,source=/tmp/build/target/release/role,target=/role \
    --mount=type=bind,from=supervisor,source=/tmp/build/target/release/files,target=/report \
    --mount=type=bind,from=supervisor,source=/tmp/build/licenses,target=/licenses \
    --mount=type=bind,from=tigrisfs,source=/tmp/build/output,target=/filesystem \
    bash /scripts/install.sh
# Selkies, while the owner acts. The local Workers runtime connects only to a
# port that is named here.
EXPOSE 8082
USER 10001
