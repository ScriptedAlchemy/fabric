FROM docker.io/library/golang:1.26.4-alpine3.22@sha256:727cfc3c40be55cd1bc9a4a059406b28a059857e3be752aa9d09531e12c20c56 AS go
FROM docker.io/library/node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e

ENV PATH=/usr/local/go/bin:$PATH GOTOOLCHAIN=local PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
COPY --from=go /usr/local/go /usr/local/go

# The signed snapshot indexes pin Chromium, GCC, zstd's build tools and all apt dependencies.
# apt reads the snapshot the base image was built from, as native/vm-image/kernel.Dockerfile does.
RUN set -eu; \
    snapshot=20261218T000000Z; \
    base="$({ grep -o 'snapshot\.debian\.org/archive/debian\(-security\)\?/[0-9]*T[0-9]*Z' /etc/apt/sources.list.d/debian.sources || true; } | sed 's|.*/||' | sort -u | paste -sd ' ' -)"; \
    if [ "$base" != "$snapshot" ]; then \
      echo "The base image was built from Debian snapshot '$base', not $snapshot. Set the snapshot and the three InRelease digests to that snapshot." >&2; \
      exit 1; \
    fi; \
    rm -f /etc/apt/sources.list.d/*; \
    printf 'deb [check-valid-until=no] http://snapshot.debian.org/archive/%s/%s %s main\n' \
      debian "$snapshot" trixie debian "$snapshot" trixie-updates debian-security "$snapshot" trixie-security > /etc/apt/sources.list; \
    apt-get -o Acquire::Retries=5 update; \
    test "$(ls /var/lib/apt/lists/*_InRelease | wc -l)" -eq 3; \
    printf '%s  /var/lib/apt/lists/snapshot.debian.org_archive_%s_%s_dists_%s_InRelease\n' \
      bfacad4ca61899ce20d4a0d439f29339f66541561b67506364efb88e27dee870 debian "$snapshot" trixie \
      4d0ac917d1bc088ab2e6ed2cacb58b87aadb9f19352e3543f80fef76fefa115d debian "$snapshot" trixie-updates \
      1b3de5bf429f8d0cb1408dfee43717c288725dcb1c28f223288f822ead80bd5f debian-security "$snapshot" trixie-security | sha256sum -c -; \
    DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::Retries=5 install -y --no-install-recommends \
      build-essential ca-certificates chromium curl fonts-liberation git gzip pigz pkg-config poppler-utils xz-utils; \
    rm -rf /var/lib/apt/lists/*

WORKDIR /opt/span
RUN set -eu; \
    curl -fSL --retry 4 https://codeload.github.com/facebook/zstd/tar.gz/refs/tags/v1.5.7 -o zstd.tar.gz; \
    echo '37d7284556b20954e56e1ca85b80226768902e2edabd3b649e9e72c0c9012ee3  zstd.tar.gz' | sha256sum -c -; \
    curl -fSL --retry 4 https://cdn.kernel.org/pub/linux/kernel/v6.x/linux-6.12.120.tar.xz -o linux-6.12.120.tar.xz; \
    echo '00cef364529fbbb19aa0b69b28292af615d60d395caff411c76c753e3292ac24  linux-6.12.120.tar.xz' | sha256sum -c -; \
    xz -d linux-6.12.120.tar.xz; \
    echo '13204dafdd4631d707c91818842da5e1b515047bdd1a2a4147d0e7cee03d73e9  linux-6.12.120.tar' | sha256sum -c -

COPY project.tar ./
COPY unkernel.wasm unkernel-memory64.wasm ./kernel/
COPY browser.mjs check.mjs test-files.txt ./
RUN set -eu; \
    echo '06c632d2396f6c96e03f89f6000710fcc2d6face34b3ac7ce076f58b289181c3  kernel/unkernel.wasm' | sha256sum -c -; \
    echo '3628fa98f35436a60387b5d7254a20b58ad42a24aa2c10850a7f32d7c3529565  kernel/unkernel-memory64.wasm' | sha256sum -c -; \
    mkdir project; tar -xf project.tar -C project; cd project; \
    echo 'c1851451cfc4c34eec0b985d4785af8effd8ac8f7a3bb0e794c0c26e127cf730  package-lock.json' | sha256sum -c -; \
    npm ci --ignore-scripts --cache /opt/span/npm-cache --no-audit --no-fund; \
    node /opt/span/browser.mjs prepare; \
    tar -cf /opt/span/dependencies.tar node_modules; \
    mkdir -p /opt/span/node_modules; \
    mv node_modules/playwright node_modules/playwright-core /opt/span/node_modules/; \
    cd /opt/span; rm -rf project npm-cache/_logs
