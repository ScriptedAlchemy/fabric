FROM node:26-bookworm@sha256:6b66aa7127c32ec7d85f8848f27144d574d5a8dae9616489ade726b912329eae
ARG TARGETARCH
RUN set -eu; case "$TARGETARCH" in \
    arm64) arch=arm64; sha=e281e58381a03c67a5f4387b0323ac57c879e24872a46e14570b1ef0690f49d0 ;; \
    amd64) arch=x64; sha=54f810059f43463d2caf9d57fec2fc04fab8f57fd207c6d77be57ff7f07ba11f ;; \
    *) exit 1 ;; esac; \
    curl -fsSL --retry 3 "https://github.com/actions/runner/releases/download/v2.339.1/actions-runner-linux-$arch-2.339.1.tar.gz" -o /runner.tar.gz; \
    echo "$sha  /runner.tar.gz" | sha256sum -c -; \
    mkdir /opt/runner; tar -xzf /runner.tar.gz -C /opt/runner; rm /runner.tar.gz
COPY --chmod=755 start-runner.sh /usr/local/bin/start-runner
RUN apt-get update && apt-get install -y --no-install-recommends jq && rm -rf /var/lib/apt/lists/*
USER node
WORKDIR /tmp
