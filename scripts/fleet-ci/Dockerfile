FROM ghcr.io/actions/actions-runner:2.339.1@sha256:c42d2486c3e48af611257202bf1616cceaa916d5b56d5a1c84a5a138d206e84f AS actions
FROM node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS node
# Exactly the version go.mod names. Any other makes Go download a toolchain in every job.
FROM golang:1.27.5-bookworm@sha256:d545147393d9f53226bb60624f0f53a6173493c9d3eb456ec800e15b9152036e AS go
# The guest images the unkernel package downloads on first use, so a test needs no network for them.
FROM node AS unkernel
ARG UNKERNEL_VERSION=0.3.0-261208-e33fa0c
ADD --checksum=sha256:554f32e33ef7ef61e9076c16dc86c3a6911f43fe7097c660376d00852fd9fcb6 https://github.com/pithings/unkernel/releases/download/v${UNKERNEL_VERSION}/distros.json /cache/v${UNKERNEL_VERSION}/
ADD --checksum=sha256:dc82c43f120ba8e0ff9444dc80da489519c8e97fcd9c979b99630e12f297046a https://github.com/pithings/unkernel/releases/download/v${UNKERNEL_VERSION}/alpine.erofs /cache/v${UNKERNEL_VERSION}/
COPY --from=repository package-lock.json scripts/fleet-ci/unkernel-cache.mjs /tmp/check/
RUN node /tmp/check/unkernel-cache.mjs /tmp/check/package-lock.json /cache
# What every job would otherwise download. A job whose lockfiles moved on downloads the difference.
FROM go AS downloads
COPY --from=node /usr/local/ /usr/local/
WORKDIR /repository
COPY --from=repository package-lock.json ./
COPY --from=repository scripts/go-download.mjs scripts/fleet-ci/npm-cache.mjs scripts/
COPY --from=repository native/bazel/go.mod native/bazel/go.sum native/bazel/
COPY --from=repository native/vm-image/agent/go.mod native/vm-image/agent/go.sum native/vm-image/agent/
COPY --from=repository native/vz/network/go.mod native/vz/network/go.sum native/vz/network/
COPY --from=repository scripts/fleet-ci/coordinator/go.mod scripts/fleet-ci/coordinator/go.sum scripts/fleet-ci/coordinator/
# Only the module archives. Without its .ziphash file, Go hashes an archive again and checks it against go.sum in the job.
RUN GOMODCACHE=/tmp/modules GOTOOLCHAIN=local node scripts/go-download.mjs native/bazel native/vm-image/agent native/vz/network scripts/fleet-ci/coordinator \
    && mkdir -p /downloads/go/cache /downloads/playwright && mv /tmp/modules/cache/download /downloads/go/cache/ \
    && find /downloads/go -name '*.ziphash' -delete
RUN npm_config_cache=/downloads/npm node scripts/npm-cache.mjs package-lock.json
# Playwright comes from the lockfile, by its digest. It names the browser build but no digest, so this pins the files.
# When a Playwright update fails here, check the new build and take the digest from the error.
ARG CHROMIUM_FILES_SHA256=afc16a873405a3bbc65e37fb94a551b84bd4ef042d5d753d0f32ea20f21d21b7
RUN if [ "$(dpkg --print-architecture)" = amd64 ]; then \
      node scripts/npm-cache.mjs package-lock.json /tmp/playwright playwright && cd /tmp/playwright && npm ci --no-audit --no-fund \
      && PLAYWRIGHT_BROWSERS_PATH=/downloads/playwright node_modules/.bin/playwright install --only-shell chromium \
      && cd /downloads/playwright && actual=$(find chromium* ffmpeg* -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum | cut -d' ' -f1) \
      && { [ "$actual" = "$CHROMIUM_FILES_SHA256" ] || { echo "Chromium's files have digest $actual, not $CHROMIUM_FILES_SHA256." >&2; exit 1; }; }; \
    fi
FROM ubuntu:26.04@sha256:a8417def3fc37c2d8cf513fe69ef871d415a45a27847779fae461c5047710edd
# buildah, crun and netavark build the guest images in a job, which has no Docker. The preview job uses gh and jq.
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      bash buildah build-essential ca-certificates crun curl gh git gzip iproute2 jq libicu78 libkrb5-3 libssl3t64 libunwind8 netavark \
      libibverbs-dev librdmacm-dev openssl pkg-config procps python3 tar unzip util-linux xz-utils zlib1g zstd \
    && if [ "$(dpkg --print-architecture)" = amd64 ]; then \
      DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        gcc-aarch64-linux-gnu libc6-dev-arm64-cross \
        fonts-liberation fonts-noto-color-emoji libasound2t64 libatk-bridge2.0-0t64 libatspi2.0-0t64 libcairo2 libcups2t64 \
        libdbus-1-3 libdrm2 libgbm1 libglib2.0-0t64 libnspr4 libnss3 libpango-1.0-0 libwayland-client0 \
        libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2; \
    else \
      DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends gcc-x86-64-linux-gnu libc6-dev-amd64-cross; \
    fi \
    && rm -rf /var/lib/apt/lists/* && useradd --uid 1001 --create-home --shell /bin/bash runner
COPY --from=node /usr/local/ /usr/local/
COPY --from=go /usr/local/go /usr/local/go
COPY --from=actions --chown=1001:1001 /home/runner/bin /home/runner/bin
COPY --from=actions --chown=1001:1001 /home/runner/externals /home/runner/externals
# The runner owns the directory, so a job that locks a newer package can still download its images here.
COPY --from=unkernel --chown=1001:1001 /cache /opt/fabric-ci/unkernel
# Each job runs in its own guest, so what it writes here reaches no other job.
COPY --from=downloads --chown=1001:1001 /downloads /opt/fabric-ci/downloads
COPY --chmod=0755 start.sh listen.sh job-started.sh /opt/fabric-ci/
COPY --chmod=0644 hook.mjs /opt/fabric-ci/
ARG RUNNER_POLICY=fabric
RUN test -n "$RUNNER_POLICY" && printf '%s\n' "$RUNNER_POLICY" > /opt/fabric-ci/policy
# Outside ~/.cache, which the guest covers with the work disk.
ENV UNKERNEL_CACHE_DIR=/opt/fabric-ci/unkernel GOMODCACHE=/opt/fabric-ci/downloads/go PLAYWRIGHT_BROWSERS_PATH=/opt/fabric-ci/downloads/playwright \
    npm_config_cache=/opt/fabric-ci/downloads/npm npm_config_prefer_offline=true
ENV HOME=/home/runner PATH=/usr/local/go/bin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
WORKDIR /home/runner
USER 1001:1001
RUN for target in aarch64 x86_64; do \
      printf 'int main(void) { return 0; }\n' | "$target-linux-gnu-gcc" -static -x c - -o /tmp/link-check && rm /tmp/link-check || exit 1; \
    done && test -r /opt/fabric-ci/hook.mjs && test -r /opt/fabric-ci/policy && node -v && npm -v && go version && buildah --version && crun --version && gh --version && jq --version && zstd --version && bin/Runner.Listener --version && rm -rf _diag
