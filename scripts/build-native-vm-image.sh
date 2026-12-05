#!/usr/bin/env bash
# Build the native command-VM image into build/native-vm/<arch>: a kernel, an
# initial RAM filesystem holding BusyBox and the command agent, and
# manifest.json with the digest of each file and of every network input.
#
#   scripts/build-native-vm-image.sh            # arm64, the tested target
#   scripts/build-native-vm-image.sh x86_64     # same recipe; never built or booted
#
# NATIVE_VM_IMAGE_DIR=<directory> writes there instead. The build runs in
# Docker; the first run compiles the kernel and takes a few minutes.
set -euo pipefail
arch="${1:-arm64}"
case "$arch" in
  arm64) platform=linux/arm64 ;;
  x86_64) platform=linux/amd64 ;;
  *)
    echo "usage: $0 [arm64|x86_64] (only arm64 and x86_64 have a recipe; x86_64 is untested)" >&2
    exit 2 ;;
esac
root="$(cd "$(dirname "$0")/.." && pwd)"
out="${NATIVE_VM_IMAGE_DIR:-$root/build/native-vm/$arch}"
mkdir -p "$out"
staging="$(mktemp -d "$out/.build.XXXXXX")"
trap 'rm -rf "$staging"' EXIT
started=$SECONDS
docker build --platform "$platform" --target image --output "type=local,dest=$staging" "$root/native/vm-image"
kernel="$(sed -n 's/^  "kernel": "\(.*\)",$/\1/p' "$staging/manifest.json")"
for file in "$kernel" initramfs.cpio.gz manifest.json; do mv -f "$staging/$file" "$out/$file"; done
# Remove artifacts from the prebuilt-kernel recipe after publishing the manifest.
rm -f "$out/config"
echo "built the $arch native VM image in $((SECONDS - started)) seconds: $out"
