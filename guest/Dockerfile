FROM debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979 AS base
ARG DEBIAN_FRONTEND=noninteractive
RUN test "$(dpkg --print-architecture)" = amd64 \
    && useradd --create-home --uid 10001 --user-group --shell /usr/sbin/nologin guest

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

FROM base AS chrome
# Pin Chrome separately and resolve Debian dependencies with security fixes.
# hadolint ignore=DL3008
RUN --mount=type=bind,from=chrome-package,source=/deb,target=/deb \
    apt-get update --error-on=any \
    && printf '%s\n' 'repo_add_once="false"' 'repo_reenable_on_distupgrade="false"' >/etc/default/google-chrome \
    && apt-get install -y --no-install-recommends /deb/chrome.deb fonts-noto-cjk openssl \
    && rm -f /etc/cron.daily/google-chrome \
    && test ! -e /etc/apt/sources.list.d/google-chrome.sources \
    && rm -rf /var/lib/apt/lists/*

FROM chrome AS browser
RUN --network=none --mount=type=tmpfs,target=/tmp \
    --mount=type=bind,target=/scripts \
    --mount=type=bind,from=browse-package,source=/home/guest,target=/checked \
    bash /scripts/install.sh
USER 10001
