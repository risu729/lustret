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

FROM golang:1.27.5-trixie@sha256:9e90ede802d84ae4c908cea5ebd9751386bd5c925d94e51c45b38844341e4e50 AS compiler
ENV HOME=/tmp/build GOPATH=/tmp/build/go
USER nobody
RUN mkdir -m 0700 "$HOME"
WORKDIR /tmp/build

FROM compiler AS supervisor
ENV CGO_ENABLED=0 GOTOOLCHAIN=local GOPROXY=off
# Create the destination as the compiler first. A directory created by
# COPY with the source files' 0444 mode cannot be traversed.
RUN --network=none mkdir -p cmd/files cmd/pateat cmd/role cmd/view internal/browse internal/receipt internal/share internal/view
COPY --chmod=0444 supervisor/go.mod supervisor/go.sum ./
RUN GOPROXY=https://proxy.golang.org go mod download
COPY --chmod=0444 supervisor/display.go supervisor/display_test.go supervisor/field.go supervisor/field.js supervisor/field_test.go supervisor/main.go supervisor/main_test.go supervisor/network.go supervisor/network_test.go supervisor/relay.go supervisor/relay_test.go supervisor/reset.go supervisor/reset.js supervisor/reset_test.go supervisor/view.go supervisor/view_test.go chrome.lock ./
COPY --chmod=0444 supervisor/cmd/files/main.go supervisor/cmd/files/main_test.go ./cmd/files/
COPY --chmod=0444 supervisor/cmd/pateat/main.go supervisor/cmd/pateat/main_test.go ./cmd/pateat/
COPY --chmod=0444 supervisor/cmd/role/main.go supervisor/cmd/role/main_test.go ./cmd/role/
COPY --chmod=0444 supervisor/cmd/view/main.go ./cmd/view/
COPY --chmod=0444 supervisor/internal/browse/browse.go ./internal/browse/
COPY --chmod=0444 supervisor/internal/receipt/receipt.go ./internal/receipt/
COPY --chmod=0444 supervisor/internal/share/share.go supervisor/internal/share/share_test.go ./internal/share/
COPY --chmod=0444 supervisor/internal/view/view.go ./internal/view/
RUN --network=none go test ./... \
    && go build -trimpath -buildvcs=false -ldflags="-s -w" -o pateat ./cmd/pateat \
    && go build -trimpath -buildvcs=false -ldflags="-s -w" -o role ./cmd/role \
    && go build -trimpath -buildvcs=false -ldflags="-s -w" -o files ./cmd/files \
    && go build -trimpath -buildvcs=false -ldflags="-s -w" -o view ./cmd/view \
    && install -m 0444 "$(go list -m -f '{{.Dir}}' github.com/coder/websocket)/LICENSE.txt" websocket-license \
    && read -r name version <chrome.lock \
    && test "$name" = google-chrome-stable \
    && go build -trimpath -buildvcs=false -ldflags "-s -w -X main.product=Chrome/${version%-*}" -o supervisor .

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
    --mount=type=bind,from=supervisor,source=/tmp/build/supervisor,target=/supervisor \
    --mount=type=bind,from=supervisor,source=/tmp/build/pateat,target=/pateat \
    --mount=type=bind,from=supervisor,source=/tmp/build/role,target=/role \
    --mount=type=bind,from=supervisor,source=/tmp/build/files,target=/report \
    --mount=type=bind,from=supervisor,source=/tmp/build/view,target=/view \
    --mount=type=bind,from=supervisor,source=/tmp/build/websocket-license,target=/websocket-license \
    --mount=type=bind,from=tigrisfs,source=/tmp/build/output,target=/filesystem \
    bash /scripts/install.sh
# Selkies, while the owner acts. The local Workers runtime connects only to a
# port that is named here.
EXPOSE 8082
USER 10001
