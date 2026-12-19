FROM node:26-bookworm@sha256:46b1474ea201f33d5e7e48161021d9951de265d886ec0e638ebfb430ac3e84be AS node
FROM golang:1.27.5-bookworm@sha256:c86144cee9ad7147914f483dad1b52a6442f6330eb5f092b9647d1719822990c AS go
FROM ghcr.io/actions/actions-runner:2.339.1@sha256:c42d2486c3e48af611257202bf1616cceaa916d5b56d5a1c84a5a138d206e84f AS base
USER root
WORKDIR /
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm && \
    ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx && \
    ln -s /home/runner /opt/runner && rm -f /usr/bin/sudo
COPY --chmod=755 start-runner.sh /usr/local/bin/start-runner
USER runner
WORKDIR /tmp

FROM base AS ci
USER root
WORKDIR /
ARG TARGETARCH
RUN set -eu; set --; \
    if [ "$TARGETARCH" = amd64 ]; then set -- gcc-aarch64-linux-gnu libc6-dev-arm64-cross; fi; \
    apt-get update && apt-get install -y --no-install-recommends "$@" \
    build-essential python3 pkg-config zstd rsync cpio e2fsprogs xz-utils util-linux mount procps \
    fonts-liberation libasound2t64 libatk-bridge2.0-0t64 libatk1.0-0t64 libatspi2.0-0t64 \
    libcairo2 libcups2t64 libdbus-1-3 libdrm2 libgbm1 libglib2.0-0t64 libnspr4 libnss3 \
    libpango-1.0-0 libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=go /usr/local/go /usr/local/go
ENV PATH="/usr/local/go/bin:${PATH}"
COPY --chmod=755 start-ci.sh /usr/local/bin/start-runner
COPY --chmod=755 start-runner.sh /usr/local/bin/run-as-runner

FROM ci AS kernel
RUN apt-get update && apt-get install -y --no-install-recommends \
    gnupg cmake ninja-build flex bison bc m4 perl zlib1g-dev libelf-dev libssl-dev kmod \
    && curl -fsSL --retry 3 https://apt.llvm.org/llvm-snapshot.gpg.key -o /tmp/llvm.asc \
    && test "$(gpg --show-keys --with-colons /tmp/llvm.asc | awk -F: '$1=="fpr" {print $10;exit}')" = 6084F3CF814B57C1CF12EFD515CF4D18AF4F7421 \
    && gpg --dearmor -o /usr/share/keyrings/llvm.gpg /tmp/llvm.asc \
    && echo 'deb [signed-by=/usr/share/keyrings/llvm.gpg] https://apt.llvm.org/noble/ llvm-toolchain-noble-22 main' > /etc/apt/sources.list.d/llvm.list \
    && apt-get update && apt-get install -y --no-install-recommends clang-22 lld-22 llvm-22 \
    && rm -rf /var/lib/apt/lists/* /tmp/llvm.asc
RUN curl -fsSL --retry 3 https://ziglang.org/download/0.16.0/zig-aarch64-linux-0.16.0.tar.xz -o /tmp/zig.tar.xz \
    && echo 'ea4b09bfb22ec6f6c6ceac57ab63efb6b46e17ab08d21f69f3a48b38e1534f17  /tmp/zig.tar.xz' | sha256sum -c - \
    && mkdir /opt/zig && tar -xJf /tmp/zig.tar.xz -C /opt/zig --strip-components=1 && rm /tmp/zig.tar.xz
ENV PATH="/opt/zig:/usr/lib/llvm-22/bin:${PATH}"

FROM base AS runner
ARG SPAN_UID=1000
USER root
RUN test "$SPAN_UID" -gt 0
USER ${SPAN_UID}
