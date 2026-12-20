FROM ghcr.io/actions/actions-runner:2.339.1@sha256:c42d2486c3e48af611257202bf1616cceaa916d5b56d5a1c84a5a138d206e84f AS actions
FROM node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS node
FROM golang:1.27-bookworm@sha256:d545147393d9f53226bb60624f0f53a6173493c9d3eb456ec800e15b9152036e AS go
# The ARM64 helper is distributed to hosts with glibc 2.35.
FROM ubuntu:22.04@sha256:f8094bc50f643efc04935a4bc01e4050c7e117cfaefc6653c8215aa876f7762f AS runner-arm64
RUN test "$(getconf GNU_LIBC_VERSION)" = "glibc 2.35"
FROM ubuntu:26.04@sha256:a8417def3fc37c2d8cf513fe69ef871d415a45a27847779fae461c5047710edd AS runner-amd64
FROM runner-${TARGETARCH}
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      bash build-essential ca-certificates curl git gzip iproute2 libkrb5-3 libunwind8 \
      libibverbs-dev librdmacm-dev openssl pkg-config procps python3 tar unzip util-linux xz-utils zlib1g zstd \
    && if [ "$(dpkg --print-architecture)" = amd64 ]; then \
      DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        libicu78 libssl3t64 fonts-liberation fonts-noto-color-emoji libasound2t64 libatk-bridge2.0-0t64 libatspi2.0-0t64 libcairo2 libcups2t64 \
        libdbus-1-3 libdrm2 libgbm1 libglib2.0-0t64 libnspr4 libnss3 libpango-1.0-0 libwayland-client0 \
        libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2; \
    else \
      DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends libicu70 libssl3; \
    fi \
    && rm -rf /var/lib/apt/lists/* && useradd --uid 1001 --create-home --shell /bin/bash runner
COPY --from=node /usr/local/ /usr/local/
COPY --from=go /usr/local/go /usr/local/go
COPY --from=actions --chown=1001:1001 /home/runner/bin /home/runner/bin
COPY --from=actions --chown=1001:1001 /home/runner/externals /home/runner/externals
COPY --chmod=0755 start.sh listen.sh job-started.sh /opt/fabric-ci/
COPY hook.mjs /opt/fabric-ci/
ENV HOME=/home/runner PATH=/usr/local/go/bin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
WORKDIR /home/runner
USER 1001:1001
RUN node -v && npm -v && go version && zstd --version && bin/Runner.Listener --version && rm -rf _diag
