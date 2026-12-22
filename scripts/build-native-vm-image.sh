#!/usr/bin/env bash
# Build the native command-VM image into build/native-vm/<variant>: a kernel, an
# initial RAM filesystem holding BusyBox and the command agent, and
# manifest.json with the digest of each file and of every network input.
#
#   scripts/build-native-vm-image.sh            # arm64
#   scripts/build-native-vm-image.sh arm64-64k  # arm64 with 64 KiB pages
#   scripts/build-native-vm-image.sh x86_64     # x86-64, same recipe
#
# NATIVE_VM_IMAGE_DIR=<directory> writes there instead. The builds run in
# Docker, or with buildah where there is none. build-kernel.sh compiles the
# kernel, which takes a few minutes until Docker has it cached; Dockerfile adds
# the agent, which takes seconds.
# NATIVE_VM_KERNEL_DIR=<directory> keeps the kernel part there and reuses the one
# it finds. A part from other sources or for another variant is built again.
# NATIVE_VM_GO_MODULES=<directory> is a Go module cache's cache/download. The
# agent's modules come from there, and from the network if it lacks one.
set -euo pipefail
variant="${1:-arm64}"
case "$variant" in
  arm64|arm64-64k) platform=linux/arm64 ;;
  x86_64) platform=linux/amd64 ;;
  *)
    echo "usage: $0 [arm64|arm64-64k|x86_64]" >&2
    exit 2 ;;
esac
root="$(cd "$(dirname "$0")/.." && pwd)"
out="${NATIVE_VM_IMAGE_DIR:-$root/build/native-vm/$variant}"
mkdir -p "$out"
staging="$(mktemp -d "$out/.build.XXXXXX")"
trap 'rm -rf "$staging"' EXIT
started=$SECONDS
recipe="$root/native/vm-image"
part="${NATIVE_VM_KERNEL_DIR:-$staging/kernel}"
modules="${NATIVE_VM_GO_MODULES:-$staging/modules}"
mkdir -p "$modules"
join() {
  "$recipe/container-build.sh" --platform "$platform" --build-arg "NATIVE_VM_VARIANT=$variant" --build-context "kernel=$part" --build-context "modules=$modules" \
    --target "$1" --output "type=local,dest=$staging" "$recipe"
}
if [ -f "$part/kernel.json" ]; then
  join kernel-check
  if [ -s "$staging/refused" ]; then
    cat "$staging/refused" >&2
    rm "$part/kernel.json"
  fi
fi
if [ ! -f "$part/kernel.json" ]; then
  mkdir -p "$part"
  "$recipe/build-kernel.sh" "$variant" "$part"
  echo "built the $variant kernel part in $((SECONDS - started)) seconds"
fi
join image
kernel="$(sed -n 's/^  "kernel": "\(.*\)",$/\1/p' "$staging/manifest.json")"
for file in "$kernel" initramfs.cpio.gz manifest.json; do mv -f "$staging/$file" "$out/$file"; done
# Remove artifacts from the prebuilt-kernel recipe after publishing the manifest.
rm -f "$out/config"
echo "built the $variant native VM image in $((SECONDS - started)) seconds: $out"
