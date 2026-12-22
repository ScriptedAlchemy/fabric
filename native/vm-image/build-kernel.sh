#!/usr/bin/env bash
# Build the kernel part of a guest image: build-kernel.sh VARIANT DIRECTORY
#
# Everything that decides the kernel is in this file or in one that
# kernel.Dockerfile copies. kernel.json records them all, and CI keys the part on
# them, so a kernel built with other arguments is never reused.
set -euo pipefail
case "$1" in x86_64) platform=linux/amd64 ;; *) platform=linux/arm64 ;; esac
recipe="$(cd "$(dirname "$0")" && pwd)"
"$recipe/container-build.sh" --platform "$platform" --build-arg "NATIVE_VM_VARIANT=$1" --file "$recipe/kernel.Dockerfile" \
  --target kernel-part --output "type=local,dest=$2" "$recipe"
