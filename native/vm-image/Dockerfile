# The native command-VM image: a kernel built from a kernel.org tarball,
# BusyBox from a Debian snapshot, and the agent as init. Every network input
# is named below with its digest; a mismatch fails the build. The final stage
# holds only the kernel, the initial RAM filesystem and manifest.json.
ARG GO_IMAGE=docker.io/library/golang:1.26.4-alpine3.22@sha256:727cfc3c40be55cd1bc9a4a059406b28a059857e3be752aa9d09531e12c20c56
ARG DEBIAN_IMAGE=docker.io/library/debian:trixie-slim@sha256:353279db7fe205451ab3aaf24621c31ce51c344b72fc8a1e9e8003dc03833747

FROM ${GO_IMAGE} AS tools
ARG TARGETARCH
WORKDIR /src
COPY agent agent
COPY archive.go archive.go
RUN cd agent && CGO_ENABLED=0 GOOS=linux GOARCH=$TARGETARCH go test -mod=readonly -vet=all . && \
    CGO_ENABLED=0 GOOS=linux GOARCH=$TARGETARCH go build -mod=readonly -trimpath -ldflags='-s -w -buildid=' -o /out/fabric-agent . && \
    cd .. && CGO_ENABLED=0 go build -trimpath -ldflags='-s -w -buildid=' -o /out/archive archive.go

FROM ${DEBIAN_IMAGE} AS build
ARG TARGETARCH
ARG DEBIAN_SNAPSHOT=20261218T000000Z
ARG DEBIAN_INRELEASE_SHA256=bfacad4ca61899ce20d4a0d439f29339f66541561b67506364efb88e27dee870
ARG DEBIAN_UPDATES_INRELEASE_SHA256=4d0ac917d1bc088ab2e6ed2cacb58b87aadb9f19352e3543f80fef76fefa115d
ARG DEBIAN_SECURITY_INRELEASE_SHA256=1b3de5bf429f8d0cb1408dfee43717c288725dcb1c28f223288f822ead80bd5f
ARG KERNEL_VERSION=6.12.120
ARG KERNEL_SHA256=00cef364529fbbb19aa0b69b28292af615d60d395caff411c76c753e3292ac24
SHELL ["/bin/bash", "-euo", "pipefail", "-c"]
# The snapshot's signed indexes name the digest of every package apt installs,
# so pinning the indexes pins the toolchain and BusyBox. The base image was
# built from one snapshot of the same three suites, so apt must read that
# snapshot: an older one cannot install development packages for the newer
# libraries the base already holds.
RUN base="$({ grep -o 'snapshot\.debian\.org/archive/debian\(-security\)\?/[0-9]*T[0-9]*Z' /etc/apt/sources.list.d/debian.sources || true; } | sed 's|.*/||' | sort -u | paste -sd ' ' -)" && \
    if [ "$base" != "${DEBIAN_SNAPSHOT}" ]; then \
      echo "The base image was built from Debian snapshot '$base', not ${DEBIAN_SNAPSHOT}. Set DEBIAN_SNAPSHOT and the three InRelease digests to that snapshot." >&2; \
      exit 1; \
    fi && \
    rm -f /etc/apt/sources.list.d/* && \
    printf 'deb [check-valid-until=no] http://snapshot.debian.org/archive/%s/%s %s main\n' \
      debian "${DEBIAN_SNAPSHOT}" trixie debian "${DEBIAN_SNAPSHOT}" trixie-updates debian-security "${DEBIAN_SNAPSHOT}" trixie-security > /etc/apt/sources.list && \
    apt-get -o Acquire::Retries=5 update && \
    test "$(ls /var/lib/apt/lists/*_InRelease | wc -l)" -eq 3 && \
    printf '%s  /var/lib/apt/lists/snapshot.debian.org_archive_%s_%s_dists_%s_InRelease\n' \
      "${DEBIAN_INRELEASE_SHA256}" debian "${DEBIAN_SNAPSHOT}" trixie \
      "${DEBIAN_UPDATES_INRELEASE_SHA256}" debian "${DEBIAN_SNAPSHOT}" trixie-updates \
      "${DEBIAN_SECURITY_INRELEASE_SHA256}" debian-security "${DEBIAN_SNAPSHOT}" trixie-security | sha256sum -c - && \
    DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::Retries=5 install -y --no-install-recommends \
      bc bison build-essential busybox-static ca-certificates curl flex libelf-dev libssl-dev perl xz-utils
WORKDIR /work
RUN curl -fsSL --retry 5 "https://cdn.kernel.org/pub/linux/kernel/v6.x/linux-${KERNEL_VERSION}.tar.xz" -o linux.tar.xz && \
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
COPY --from=tools /out/fabric-agent /out/archive /work/tools/
COPY agent/ /work/sources/agent/
COPY archive.go Dockerfile /work/sources/
ARG GO_IMAGE
ARG DEBIAN_IMAGE
# Linux opens /dev/console before starting init. Go opens /dev/null for any
# missing standard descriptors if the virtio console is still registering.
# The recorded agent sources skip what isNativeSetupInput in
# scripts/native-image-check.mjs skips, so a packaged installation can check them.
RUN mkdir -p rootfs/bin rootfs/dev rootfs/etc rootfs/proc rootfs/root rootfs/run rootfs/sys rootfs/tmp && \
    mknod -m 0600 rootfs/dev/console c 5 1 && \
    mknod -m 0666 rootfs/dev/null c 1 3 && \
    cp /usr/bin/busybox rootfs/bin/busybox && chmod 0755 rootfs/bin/busybox && \
    for applet in $(rootfs/bin/busybox --list); do [ "$applet" = busybox ] || ln -s busybox "rootfs/bin/$applet"; done && \
    printf 'root:x:0:0:root:/root:/bin/sh\nnobody:x:65534:65534:nobody:/:/bin/false\n' > rootfs/etc/passwd && \
    printf 'root:x:0:\nnogroup:x:65534:\n' > rootfs/etc/group && \
    cp tools/fabric-agent rootfs/init && chmod 0755 rootfs/init && chmod 1777 rootfs/tmp && \
    tools/archive rootfs initramfs.cpio && gzip -n -9 < initramfs.cpio > /out/initramfs.cpio.gz && \
    kernel="$(cat kernel.name)" && \
    case "$(grep -E '^CONFIG_(ARM64_(4K|16K|64K)_PAGES|X86_64)=y$' kernel.final.config)" in \
      CONFIG_ARM64_4K_PAGES=y|CONFIG_X86_64=y) page_size=4096 ;; \
      CONFIG_ARM64_16K_PAGES=y) page_size=16384 ;; \
      CONFIG_ARM64_64K_PAGES=y) page_size=65536 ;; \
      *) echo "unknown kernel page size" >&2; exit 1 ;; \
    esac && \
    digest() { sha256sum "$1" | cut -d' ' -f1; } && \
    version() { dpkg-query -W -f '${Version}' "$1"; } && \
    agent_protocol="$(sed -n -E 's/^[[:space:]]*protocol[[:space:]]*=[[:space:]]*([0-9]+)$/\1/p' sources/agent/main.go)" && \
    { [ -n "$agent_protocol" ] || { echo "agent/main.go declares no protocol" >&2; exit 1; }; } && \
    { \
      echo '{'; \
      echo '  "format": 1,'; \
      echo "  \"architecture\": \"$TARGETARCH\","; \
      echo "  \"pageSize\": $page_size,"; \
      echo "  \"agentProtocol\": $agent_protocol,"; \
      echo "  \"kernel\": \"$kernel\","; \
      echo '  "initramfs": "initramfs.cpio.gz",'; \
      echo '  "files": {'; \
      echo "    \"$kernel\": {\"sha256\": \"$(digest "/out/$kernel")\", \"bytes\": $(stat -c %s "/out/$kernel")},"; \
      echo "    \"initramfs.cpio.gz\": {\"sha256\": \"$(digest /out/initramfs.cpio.gz)\", \"bytes\": $(stat -c %s /out/initramfs.cpio.gz)}"; \
      echo '  },'; \
      echo '  "inputs": ['; \
      echo "    {\"kind\": \"container\", \"name\": \"golang\", \"reference\": \"${GO_IMAGE}\"},"; \
      echo "    {\"kind\": \"container\", \"name\": \"debian\", \"reference\": \"${DEBIAN_IMAGE}\"},"; \
      echo "    {\"kind\": \"apt-index\", \"name\": \"debian-snapshot\", \"url\": \"http://snapshot.debian.org/archive/debian/${DEBIAN_SNAPSHOT}/dists/trixie/InRelease\", \"sha256\": \"${DEBIAN_INRELEASE_SHA256}\"},"; \
      echo "    {\"kind\": \"apt-index\", \"name\": \"debian-updates-snapshot\", \"url\": \"http://snapshot.debian.org/archive/debian/${DEBIAN_SNAPSHOT}/dists/trixie-updates/InRelease\", \"sha256\": \"${DEBIAN_UPDATES_INRELEASE_SHA256}\"},"; \
      echo "    {\"kind\": \"apt-index\", \"name\": \"debian-security-snapshot\", \"url\": \"http://snapshot.debian.org/archive/debian-security/${DEBIAN_SNAPSHOT}/dists/trixie-security/InRelease\", \"sha256\": \"${DEBIAN_SECURITY_INRELEASE_SHA256}\"},"; \
      echo "    {\"kind\": \"source\", \"name\": \"linux\", \"version\": \"${KERNEL_VERSION}\", \"url\": \"https://cdn.kernel.org/pub/linux/kernel/v6.x/linux-${KERNEL_VERSION}.tar.xz\", \"sha256\": \"${KERNEL_SHA256}\"}"; \
      echo '  ],'; \
      echo "  \"packages\": {\"busybox-static\": \"$(version busybox-static)\", \"gcc\": \"$(version gcc)\", \"binutils\": \"$(version binutils)\"},"; \
      echo '  "sources": {'; \
      for file in $(cd sources && find agent -type f | LC_ALL=C sort); do \
        case "/$file" in \
          */build|*/build/*|*/test|*/test/*|*/tests|*/tests/*|*/testdata|*/testdata/*|*_test.go|*.a|*.bin|*.o|*.obj|*.node) continue ;; \
        esac; \
        echo "    \"$file\": \"$(digest "sources/$file")\","; \
      done; \
      echo "    \"archive.go\": \"$(digest sources/archive.go)\","; \
      echo "    \"Dockerfile\": \"$(digest sources/Dockerfile)\","; \
      echo "    \"kernel.config\": \"$(digest kernel.config)\","; \
      echo "    \"kernel.$TARGETARCH.config\": \"$(digest "kernel.$TARGETARCH.config")\","; \
      if [ "$NATIVE_VM_VARIANT" = arm64-64k ]; then \
        echo "    \"kernel.arm64-64k.config\": \"$(digest kernel.arm64-64k.config)\","; \
      fi; \
      for file in patches/*.patch; do echo "    \"$file\": \"$(digest "$file")\","; done; \
      echo "    \"kernel.final.config\": \"$(digest kernel.final.config)\""; \
      echo '  }'; \
      echo '}'; \
    } > /out/manifest.json

FROM scratch AS image
COPY --from=build /out/ /
