# The native command-VM image: the kernel part that kernel.Dockerfile built, and
# an initial RAM filesystem with its BusyBox and the agent as init. The build
# takes the kernel part as the named context `kernel` and compiles no kernel;
# scripts/build-native-vm-image.sh supplies it, and the context `modules`, a Go
# module proxy directory that may be empty. The final stage holds only the
# kernel, the initial RAM filesystem and manifest.json.
ARG GO_IMAGE=docker.io/library/golang:1.26.4-alpine3.22@sha256:727cfc3c40be55cd1bc9a4a059406b28a059857e3be752aa9d09531e12c20c56

FROM ${GO_IMAGE} AS tools
WORKDIR /src
COPY archive.go manifest.go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags='-s -w -buildid=' -o /tools/archive archive.go && \
    CGO_ENABLED=0 go build -trimpath -ldflags='-s -w -buildid=' -o /tools/manifest manifest.go

# Export why a kept kernel part is refused, or an empty file if it fits.
FROM tools AS check
ARG NATIVE_VM_VARIANT
COPY --from=kernel / /kernel/
COPY . /src/
RUN mkdir /out && { /tools/manifest /src /kernel "$NATIVE_VM_VARIANT" 2> /out/refused || true; }

FROM scratch AS kernel-check
COPY --from=check /out/ /

FROM tools AS build
ARG TARGETARCH
COPY agent agent
# go.sum pins every module, whichever source it comes from.
RUN --mount=type=bind,from=modules,target=/modules \
    export GOPROXY=file:///modules,https://proxy.golang.org,direct && \
    cd agent && CGO_ENABLED=0 GOOS=linux GOARCH=$TARGETARCH go test -mod=readonly -vet=all . && \
    CGO_ENABLED=0 GOOS=linux GOARCH=$TARGETARCH go build -mod=readonly -trimpath -ldflags='-s -w -buildid=' -o /tools/fabric-agent .
COPY --from=kernel / /kernel/
COPY . /src/
ARG GO_IMAGE
ARG NATIVE_VM_VARIANT
# manifest refuses a kernel part built from other sources or for another variant.
RUN mkdir -p /out && cd / && \
    mkdir -p rootfs/bin rootfs/dev rootfs/etc rootfs/proc rootfs/root rootfs/run rootfs/sys rootfs/tmp && \
    cp /kernel/busybox rootfs/bin/busybox && chmod 0755 rootfs/bin/busybox && \
    for applet in $(rootfs/bin/busybox --list); do [ "$applet" = busybox ] || ln -s busybox "rootfs/bin/$applet"; done && \
    printf 'root:x:0:0:root:/root:/bin/sh\nnobody:x:65534:65534:nobody:/:/bin/false\n' > rootfs/etc/passwd && \
    printf 'root:x:0:\nnogroup:x:65534:\n' > rootfs/etc/group && \
    cp /tools/fabric-agent rootfs/init && chmod 0755 rootfs/init && chmod 1777 rootfs/tmp && \
    /tools/archive rootfs initramfs.cpio && rootfs/bin/busybox gzip -9 < initramfs.cpio > /out/initramfs.cpio.gz && \
    /tools/manifest /src /kernel "$NATIVE_VM_VARIANT" /out "$GO_IMAGE"

FROM scratch AS image
COPY --from=build /out/ /
