# The slow part of the native command-VM image: a kernel built from a kernel.org
# tarball and BusyBox from a Debian snapshot. Dockerfile adds the agent to it, so
# an agent change never reaches this file. Every network input is named below
# with its digest; a mismatch fails the build. kernel.json records what the part
# was built from.
ARG DEBIAN_IMAGE=docker.io/library/debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979

FROM ${DEBIAN_IMAGE} AS build
ARG TARGETARCH
ARG DEBIAN_SNAPSHOT=20261218T000000Z
ARG DEBIAN_INRELEASE_SHA256=bfacad4ca61899ce20d4a0d439f29339f66541561b67506364efb88e27dee870
ARG DEBIAN_UPDATES_INRELEASE_SHA256=4d0ac917d1bc088ab2e6ed2cacb58b87aadb9f19352e3543f80fef76fefa115d
ARG DEBIAN_SECURITY_INRELEASE_SHA256=1b3de5bf429f8d0cb1408dfee43717c288725dcb1c28f223288f822ead80bd5f
ARG KERNEL_VERSION=7.3.10
ARG KERNEL_SHA256=42d0e97a7573f377b98f372b69a71c4e7551c9694937917134f076d4961030a1
SHELL ["/bin/bash", "-euo", "pipefail", "-c"]
# The snapshot's signed indexes name the digest of every package apt installs,
# so pinning the indexes pins the toolchain and BusyBox. The base image was
# built from one snapshot of the same three suites, so apt must read that
# snapshot: an older one cannot install development packages for the newer
# libraries the base already holds. apt downloads as root, because a build with
# one user ID has no other user to switch to.
RUN base="$({ grep -o 'snapshot\.debian\.org/archive/debian\(-security\)\?/[0-9]*T[0-9]*Z' /etc/apt/sources.list.d/debian.sources || true; } | sed 's|.*/||' | sort -u | paste -sd ' ' -)" && \
    if [ "$base" != "${DEBIAN_SNAPSHOT}" ]; then \
      echo "The base image was built from Debian snapshot '$base', not ${DEBIAN_SNAPSHOT}. Set DEBIAN_SNAPSHOT and the three InRelease digests to that snapshot." >&2; \
      exit 1; \
    fi && \
    rm -f /etc/apt/sources.list.d/* && \
    printf 'deb [check-valid-until=no] http://snapshot.debian.org/archive/%s/%s %s main\n' \
      debian "${DEBIAN_SNAPSHOT}" trixie debian "${DEBIAN_SNAPSHOT}" trixie-updates debian-security "${DEBIAN_SNAPSHOT}" trixie-security > /etc/apt/sources.list && \
    echo 'APT::Sandbox::User "root";' > /etc/apt/apt.conf.d/sandbox && \
    apt-get -o Acquire::Retries=5 update && \
    test "$(ls /var/lib/apt/lists/*_InRelease | wc -l)" -eq 3 && \
    printf '%s  /var/lib/apt/lists/snapshot.debian.org_archive_%s_%s_dists_%s_InRelease\n' \
      "${DEBIAN_INRELEASE_SHA256}" debian "${DEBIAN_SNAPSHOT}" trixie \
      "${DEBIAN_UPDATES_INRELEASE_SHA256}" debian "${DEBIAN_SNAPSHOT}" trixie-updates \
      "${DEBIAN_SECURITY_INRELEASE_SHA256}" debian-security "${DEBIAN_SNAPSHOT}" trixie-security | sha256sum -c - && \
    DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::Retries=5 install -y --no-install-recommends \
      bc bison build-essential busybox-static ca-certificates curl flex libelf-dev libssl-dev perl xz-utils
WORKDIR /work
RUN curl -fsSL --retry 5 "https://cdn.kernel.org/pub/linux/kernel/v7.x/linux-${KERNEL_VERSION}.tar.xz" -o linux.tar.xz && \
    echo "${KERNEL_SHA256}  linux.tar.xz" | sha256sum -c - && \
    mkdir linux && tar -xJf linux.tar.xz -C linux --strip-components=1 && rm linux.tar.xz
COPY patches/ patches/
RUN export LC_ALL=C && for file in patches/*.patch; do \
      patch --directory=linux --strip=1 --fuzz=0 --forward --batch < "$file"; \
    done
COPY kernel.config kernel.arm64.config kernel.arm64-64k.config kernel.amd64.config ./
ARG NATIVE_VM_VARIANT
RUN case "$TARGETARCH" in \
      arm64) karch=arm64 base=defconfig target=Image ;; \
      amd64) karch=x86 base=x86_64_defconfig target=bzImage ;; \
      *) echo "no kernel recipe for $TARGETARCH" >&2; exit 2 ;; \
    esac && \
    export KBUILD_BUILD_TIMESTAMP='Thu Jan  1 00:00:00 UTC 1970' KBUILD_BUILD_USER=fabric KBUILD_BUILD_HOST=fabric && \
    cd linux && make ARCH=$karch $base && \
    # No modules, and on arm64 no board support: a virtual machine needs neither.
    sed -i -E 's/^(CONFIG_[A-Za-z0-9_]+)=m$/# \1 is not set/' .config && \
    if [ "$karch" = arm64 ]; then sed -i -E 's/^(CONFIG_ARCH_[A-Z0-9_]+)=y$/# \1 is not set/' .config; fi && \
    cat ../kernel.config "../kernel.$TARGETARCH.config" > ../kernel.fragment && \
    if [ "$NATIVE_VM_VARIANT" = arm64-64k ]; then cat ../kernel.arm64-64k.config >> ../kernel.fragment; fi && \
    scripts/kconfig/merge_config.sh -m .config ../kernel.fragment && \
    make ARCH=$karch olddefconfig && \
    for symbol in $(grep -E '^CONFIG_[A-Za-z0-9_]+=y$' ../kernel.fragment); do \
      grep -qx "$symbol" .config || { echo "kernel configuration lost $symbol" >&2; exit 1; }; \
    done && \
    if grep -q '^CONFIG_MODULES=y' .config; then echo "kernel configuration still has modules" >&2; exit 1; fi && \
    make -j"$(nproc)" ARCH=$karch $target && \
    mkdir -p /out && cp "arch/$karch/boot/$target" "/out/$target" && cp .config /work/kernel.final.config && \
    echo "$target" > /work/kernel.name
COPY kernel.Dockerfile build-kernel.sh container-build.sh ./
ARG DEBIAN_IMAGE
RUN cp /usr/bin/busybox /out/busybox && chmod 0755 /out/busybox && \
    kernel="$(cat kernel.name)" && \
    case "$(grep -E '^CONFIG_(ARM64_(4K|16K|64K)_PAGES|X86_64)=y$' kernel.final.config)" in \
      CONFIG_ARM64_4K_PAGES=y|CONFIG_X86_64=y) page_size=4096 ;; \
      CONFIG_ARM64_16K_PAGES=y) page_size=16384 ;; \
      CONFIG_ARM64_64K_PAGES=y) page_size=65536 ;; \
      *) echo "unknown kernel page size" >&2; exit 1 ;; \
    esac && \
    digest() { sha256sum "$1" | cut -d' ' -f1; } && \
    version() { dpkg-query -W -f '${Version}' "$1"; } && \
    { \
      echo '{'; \
      echo "  \"variant\": \"$NATIVE_VM_VARIANT\","; \
      echo "  \"architecture\": \"$TARGETARCH\","; \
      echo "  \"pageSize\": $page_size,"; \
      echo "  \"kernel\": \"$kernel\","; \
      echo '  "files": {'; \
      echo "    \"$kernel\": {\"sha256\": \"$(digest "/out/$kernel")\", \"bytes\": $(stat -c %s "/out/$kernel")},"; \
      echo "    \"busybox\": {\"sha256\": \"$(digest /out/busybox)\", \"bytes\": $(stat -c %s /out/busybox)}"; \
      echo '  },'; \
      echo '  "inputs": ['; \
      echo "    {\"kind\": \"container\", \"name\": \"debian\", \"reference\": \"${DEBIAN_IMAGE}\"},"; \
      echo "    {\"kind\": \"apt-index\", \"name\": \"debian-snapshot\", \"url\": \"http://snapshot.debian.org/archive/debian/${DEBIAN_SNAPSHOT}/dists/trixie/InRelease\", \"sha256\": \"${DEBIAN_INRELEASE_SHA256}\"},"; \
      echo "    {\"kind\": \"apt-index\", \"name\": \"debian-updates-snapshot\", \"url\": \"http://snapshot.debian.org/archive/debian/${DEBIAN_SNAPSHOT}/dists/trixie-updates/InRelease\", \"sha256\": \"${DEBIAN_UPDATES_INRELEASE_SHA256}\"},"; \
      echo "    {\"kind\": \"apt-index\", \"name\": \"debian-security-snapshot\", \"url\": \"http://snapshot.debian.org/archive/debian-security/${DEBIAN_SNAPSHOT}/dists/trixie-security/InRelease\", \"sha256\": \"${DEBIAN_SECURITY_INRELEASE_SHA256}\"},"; \
      echo "    {\"kind\": \"source\", \"name\": \"linux\", \"version\": \"${KERNEL_VERSION}\", \"url\": \"https://cdn.kernel.org/pub/linux/kernel/v7.x/linux-${KERNEL_VERSION}.tar.xz\", \"sha256\": \"${KERNEL_SHA256}\"}"; \
      echo '  ],'; \
      echo "  \"packages\": {\"busybox-static\": \"$(version busybox-static)\", \"gcc\": \"$(version gcc)\", \"binutils\": \"$(version binutils)\"},"; \
      echo '  "sources": {'; \
      for file in kernel.Dockerfile build-kernel.sh container-build.sh kernel.config "kernel.$TARGETARCH.config" patches/*.patch; do echo "    \"$file\": \"$(digest "$file")\","; done; \
      if [ "$NATIVE_VM_VARIANT" = arm64-64k ]; then echo "    \"kernel.arm64-64k.config\": \"$(digest kernel.arm64-64k.config)\","; fi; \
      echo "    \"kernel.final.config\": \"$(digest kernel.final.config)\""; \
      echo '  }'; \
      echo '}'; \
    } > /out/kernel.json

FROM scratch AS kernel-part
COPY --from=build /out/ /
