# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
FROM --platform=$TARGETPLATFORM golang:1.25.5-alpine3.22@sha256:3587db7cc96576822c606d119729370dbf581931c5f43ac6d3fa03ab4ed85a10
ARG TARGETARCH
ARG ALPINE_ARCH
ARG KERNEL_SHA256
ARG BUSYBOX_SHA256
SHELL ["/bin/ash", "-eo", "pipefail", "-c"]
WORKDIR /work
RUN wget -q "https://dl-cdn.alpinelinux.org/alpine/v3.22/main/${ALPINE_ARCH}/linux-virt-6.12.120-r0.apk" -O linux-virt.apk && \
    wget -q "https://dl-cdn.alpinelinux.org/alpine/v3.22/main/${ALPINE_ARCH}/busybox-static-1.37.0-r21.apk" -O busybox-static.apk && \
    echo "${KERNEL_SHA256}  linux-virt.apk" | sha256sum -c - && \
    echo "${BUSYBOX_SHA256}  busybox-static.apk" | sha256sum -c -
COPY extract-image.go extract-image.go
RUN mkdir kernel busybox && \
    tar -xzf linux-virt.apk -C kernel && \
    tar -xzf busybox-static.apk -C busybox && \
    mkdir -p out rootfs/bin rootfs/dev rootfs/etc rootfs/modules rootfs/proc rootfs/sys rootfs/tmp && \
    if [ "$TARGETARCH" = arm64 ]; then go run extract-image.go kernel/boot/vmlinuz-virt out/Image; else cp kernel/boot/vmlinuz-virt out/Image; fi && \
    cp kernel/boot/config-6.12.120-0-virt out/config && \
    cp busybox/bin/busybox.static rootfs/bin/busybox && \
    cp kernel/lib/modules/6.12.120-0-virt/kernel/drivers/char/hw_random/virtio-rng.ko.gz rootfs/modules/ && \
    cp kernel/lib/modules/6.12.120-0-virt/kernel/fs/fuse/fuse.ko.gz rootfs/modules/ && \
    cp kernel/lib/modules/6.12.120-0-virt/kernel/fs/fuse/virtiofs.ko.gz rootfs/modules/ && \
    cp kernel/lib/modules/6.12.120-0-virt/kernel/fs/9p/9p.ko.gz rootfs/modules/ && \
    cp kernel/lib/modules/6.12.120-0-virt/kernel/net/9p/9pnet.ko.gz rootfs/modules/ && \
    cp kernel/lib/modules/6.12.120-0-virt/kernel/net/9p/9pnet_virtio.ko.gz rootfs/modules/
RUN for applet in ash sh cat cp dd dirname echo env false head id insmod kill ln ls mkdir mknod mount mv printf ps pwd readlink reboot rm rmdir sha256sum sleep stty sync test timeout touch true umount uname wc xargs yes; do \
      ln -s busybox "rootfs/bin/$applet"; \
    done && \
    chmod 0755 rootfs/bin/busybox && \
    mknod rootfs/dev/console c 5 1 && \
    mknod rootfs/dev/null c 1 3
COPY agent/ agent/
COPY archive.go archive.go
RUN cd agent && CGO_ENABLED=0 go build -trimpath -ldflags='-s -w -buildid=' -o ../rootfs/init . && cd .. && \
    CGO_ENABLED=0 go build -trimpath -ldflags='-s -w -buildid=' -o archive archive.go && \
    ./archive rootfs out/initramfs.cpio && \
    gzip -n -9 out/initramfs.cpio
RUN kernel_file_sha=$(sha256sum out/Image | cut -d' ' -f1) && \
    initrd_sha=$(sha256sum out/initramfs.cpio.gz | cut -d' ' -f1) && \
    config_sha=$(sha256sum out/config | cut -d' ' -f1) && \
    init_source_sha=$(sha256sum agent/main.go | cut -d' ' -f1) && \
    archive_source_sha=$(sha256sum archive.go | cut -d' ' -f1) && \
    extract_source_sha=$(sha256sum extract-image.go | cut -d' ' -f1) && \
    printf '%s\n' '{' \
      '  "format": 1,' \
      "  \"architecture\": \"$TARGETARCH\"," \
      '  "files": {' \
      "    \"Image\": {\"sha256\": \"$kernel_file_sha\", \"bytes\": $(wc -c < out/Image)}," \
      "    \"initramfs.cpio.gz\": {\"sha256\": \"$initrd_sha\", \"bytes\": $(wc -c < out/initramfs.cpio.gz)}," \
      "    \"config\": {\"sha256\": \"$config_sha\", \"bytes\": $(wc -c < out/config)}" \
      '  },' \
      '  "inputs": [' \
      '    {"kind":"container","reference":"docker.io/docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183"},' \
      '    {"kind":"container","reference":"docker.io/library/golang:1.25.5-alpine3.22@sha256:3587db7cc96576822c606d119729370dbf581931c5f43ac6d3fa03ab4ed85a10"},' \
      "    {\"kind\":\"apk\",\"url\":\"https://dl-cdn.alpinelinux.org/alpine/v3.22/main/${ALPINE_ARCH}/linux-virt-6.12.120-r0.apk\",\"version\":\"6.12.120-r0\",\"sha256\":\"${KERNEL_SHA256}\"}," \
      "    {\"kind\":\"apk\",\"url\":\"https://dl-cdn.alpinelinux.org/alpine/v3.22/main/${ALPINE_ARCH}/busybox-static-1.37.0-r21.apk\",\"version\":\"1.37.0-r21\",\"sha256\":\"${BUSYBOX_SHA256}\"}" \
      '  ],' \
      "  \"sources\": {\"init\":\"$init_source_sha\",\"archive.go\":\"$archive_source_sha\",\"extract-image.go\":\"$extract_source_sha\"}" \
      '}' > out/manifest.json

FROM scratch
COPY --from=0 /work/out/ /
