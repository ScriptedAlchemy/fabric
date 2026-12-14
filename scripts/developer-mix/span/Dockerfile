# The developer image, arranged for a span. Build scripts/developer-mix/Dockerfile first and pass its tag as BASE.
ARG BASE
FROM ${BASE}
# A span packs the image's home directory into shared storage each time it opens, so the toolchains move out of /root.
RUN mv /root/.cargo /opt/cargo && mv /root/.rustup /opt/rustup && mv /root/.cache/ms-playwright /opt/ms-playwright \
 && rm -rf /root/.cache /root/.npm \
 && mkdir /opt/pnpm && mv /opt/rs-pm /opt/pnpm/12.23.0 && mv /opt/t3-pm /opt/pnpm/12.26.0
COPY pnpm /usr/local/bin/pnpm
ENV CARGO_HOME=/opt/cargo RUSTUP_HOME=/opt/rustup PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright \
    PATH=/opt/cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    npm_config_manage_package_manager_versions=false npm_config_verify_deps_before_run=false
WORKDIR /work
