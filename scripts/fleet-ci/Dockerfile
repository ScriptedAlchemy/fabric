FROM ghcr.io/actions/actions-runner:2.339.1@sha256:c42d2486c3e48af611257202bf1616cceaa916d5b56d5a1c84a5a138d206e84f AS actions
FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS node
FROM golang:1.27-bookworm@sha256:d545147393d9f53226bb60624f0f53a6173493c9d3eb456ec800e15b9152036e AS go
FROM ubuntu:24.04@sha256:b70dd3c4c01054b2d52f59986b17a9b070612a0a8eee1bc8a8dde885bd120e18
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      bash build-essential ca-certificates curl git gzip libicu74 libkrb5-3 libssl3t64 libunwind8 \
      libibverbs-dev librdmacm-dev openssl procps python3 tar unzip util-linux xz-utils zlib1g \
    && rm -rf /var/lib/apt/lists/* && useradd --uid 1001 --create-home --shell /bin/bash runner
COPY --from=node /usr/local/ /usr/local/
COPY --from=go /usr/local/go /usr/local/go
COPY --from=actions --chown=1001:1001 /home/runner/bin /home/runner/bin
COPY --from=actions --chown=1001:1001 /home/runner/externals /home/runner/externals
COPY --chmod=0755 start.sh listen.sh job-started.sh /opt/fabric-ci/
COPY hook.mjs /opt/fabric-ci/
ENV HOME=/home/runner PATH=/usr/local/go/bin:/usr/local/bin:/usr/bin:/bin
WORKDIR /home/runner
USER 1001:1001
RUN node -v && npm -v && go version && bin/Runner.Listener --version && rm -rf _diag
