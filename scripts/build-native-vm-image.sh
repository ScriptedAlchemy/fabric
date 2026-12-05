#!/usr/bin/env bash
# Build a pinned native command-VM image. arm64 is the tested target; x86_64 is untested.
set -euo pipefail
arch="${1:-arm64}"
if [[ "$arch" != "arm64" && "$arch" != "x86_64" ]]; then
  echo "usage: $0 [arm64|x86_64] (only arm64 and x86_64 have pinned inputs; x86_64 is untested)" >&2
  exit 2
fi
root="$(cd "$(dirname "$0")/.." && pwd)"
case "$arch" in
  arm64)
    docker_arch=arm64
    alpine_arch=aarch64
    kernel_sha256=132433447d0470f36d56d4141abaddcae99abe8d21f198d06d416dcb6c795a4d
    busybox_sha256=0abd6363fa000084690b08e3df5500c3ea890a641d6807666c06ad2b0fa60541
    ;;
  x86_64)
    docker_arch=amd64
    alpine_arch=x86_64
    kernel_sha256=39f7de2e7b08e25a79f39b87c6f21ac23eaa65e9e36cb9dc5351b5e4ca28979c
    busybox_sha256=e2a8dd5f0d83411b35cb0d6940e160d43060e8687379757ef9f7ad610955f99b
    ;;
esac
out="${NATIVE_VM_IMAGE_DIR:-$root/build/native-vm/$arch}"
mkdir -p "$out"
started=$SECONDS
docker build --platform "linux/$docker_arch" \
  --build-arg "ALPINE_ARCH=$alpine_arch" \
  --build-arg "KERNEL_SHA256=$kernel_sha256" \
  --build-arg "BUSYBOX_SHA256=$busybox_sha256" \
  --output "type=local,dest=$out" \
  "$root/native/vm-image"
echo "built $arch native VM image in $((SECONDS - started)) seconds: $out"
