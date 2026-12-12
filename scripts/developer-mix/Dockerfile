ARG BASE
FROM ${BASE} AS tools
ENV CI=true PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 ELECTRON_SKIP_BINARY_DOWNLOAD=1
RUN rm -f /etc/apt/sources.list && echo 'deb https://deb.debian.org/debian trixie main' >/etc/apt/sources.list && echo 'deb https://deb.debian.org/debian-security trixie-security main' >>/etc/apt/sources.list && apt-get update && apt-get install -y --no-install-recommends python3 libssl-dev clang lld cmake && rm -rf /var/lib/apt/lists/*
RUN npm install --prefix /opt/t3-pm pnpm@12.26.0 && npm install --prefix /opt/rs-pm pnpm@12.23.0
FROM tools AS t3
ENV PATH=/opt/t3-pm/node_modules/.bin:$PATH npm_config_nodedir=/usr/local
COPY t3code /work/t3code
WORKDIR /work/t3code
RUN git rev-parse HEAD && pnpm install --frozen-lockfile --reporter=append-only
RUN node apps/desktop/scripts/ensure-electron-runtime.mjs
RUN find . -name node_modules -type d -prune -print0 | tar -cf /opt/t3-deps.tar --null -T -
FROM tools AS rust
ENV PATH=/opt/rs-pm/node_modules/.bin:/root/.cargo/bin:$PATH
RUN curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs -o /tmp/rust.sh && sh /tmp/rust.sh -y --profile minimal --default-toolchain nightly-2026-11-13 && rustup component add rust-src rustfmt clippy
COPY rspack /work/rspack
WORKDIR /work/rspack
RUN cargo fetch --locked --target aarch64-unknown-linux-gnu
RUN pnpm install --frozen-lockfile --reporter=append-only
FROM tools
COPY --from=rust /root/.rustup /root/.rustup
COPY --from=rust /root/.cargo /root/.cargo
COPY --from=rust /work/rspack /work/rspack
COPY --from=t3 /opt/t3-deps.tar /opt/t3-deps.tar
COPY t3code/.git /opt/t3.git
ENV CARGO_NET_OFFLINE=true CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0
WORKDIR /work
COPY t3code/docs /work/docs
COPY t3code/README.md /work/README.md
RUN npm install --prefix /opt/reader marked@17.0.1 playwright@1.64.1 && /opt/reader/node_modules/.bin/playwright install chromium --only-shell
RUN cd /work/rspack && CARGO_NET_OFFLINE=false PATH=/root/.cargo/bin:$PATH cargo fetch --locked
RUN apt-get update && apt-get install -y --no-install-recommends jq ripgrep openssh-client zip unzip libsecret-1-dev && rm -rf /var/lib/apt/lists/*
