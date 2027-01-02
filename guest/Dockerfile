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

FROM download AS cargo-about
WORKDIR /home/guest
COPY --chmod=0444 cargo-about.lock cargo-about.sh ./
USER 10001
RUN bash cargo-about.sh

FROM rust:1.101.0-slim-trixie@sha256:80ef3a39857119e38e07dec5b547e64e0834a0454a94786fd3b4addf82d18f97 AS supervisor
ENV HOME=/tmp/build CARGO_HOME=/tmp/build/cargo CARGO_TARGET_DIR=/tmp/build/target
USER nobody
RUN mkdir -m 0700 "$HOME"
WORKDIR /tmp/build/supervisor
COPY --chmod=0444 chrome.lock /tmp/build/
# Directories need the mode to be traversed.
COPY --chmod=0555 supervisor ./
# cargo-about also reads the crates of other targets before it leaves them out.
RUN cargo fetch --locked
RUN --network=none cargo test --frozen --release \
    && cargo build --frozen --release
COPY --from=cargo-about --chmod=0555 /home/guest/cargo-about /tmp/build/
# A crate without a license file would get the general text, without its authors.
RUN --network=none /tmp/build/cargo-about generate --frozen --fail --output-file /tmp/build/licenses about.hbs \
    && ! grep -F '<copyright holders>' /tmp/build/licenses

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
    bash /scripts/install.sh
# Selkies, while the owner acts. The local Workers runtime connects only to a
# port that is named here.
EXPOSE 8082
USER 10001
