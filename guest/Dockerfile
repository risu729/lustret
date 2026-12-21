FROM debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979 AS base
ARG DEBIAN_FRONTEND=noninteractive
RUN test "$(dpkg --print-architecture)" = amd64 \
    && useradd --create-home --uid 10001 --user-group --shell /usr/sbin/nologin guest

FROM base AS download
RUN apt-get update --error-on=any \
    && apt-get install -y --no-install-recommends ca-certificates curl

FROM download AS chrome-package
RUN apt-get install -y --no-install-recommends gpg
WORKDIR /verify
COPY chrome.lock chrome.sh ./
RUN bash chrome.sh

FROM download AS browse-package
RUN apt-get install -y --no-install-recommends nodejs unzip
WORKDIR /home/guest
COPY --chmod=0444 browse.lock browse.mjs prepare.mjs ./
USER guest
RUN node prepare.mjs

FROM base AS chrome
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
USER guest
