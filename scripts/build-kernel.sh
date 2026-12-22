#!/usr/bin/env bash
# Build the local UP and SMP kernels from third_party/unkernel in an arm64
# Debian container, with Docker or, where there is none, with buildah, then bundle them with the published npm package's userland
# and the checkout's guest tools.
#
#   scripts/build-kernel.sh              # unkernel.wasm and unkernel-memory64.wasm
#   scripts/build-kernel.sh --cpu-online # unkernel-cpu-online.wasm
#
# KERNEL_OUT=<directory> writes there instead of build/; KERNEL_VOLUME=<name>
# uses another Docker volume. The first run builds LLVM's wasm-ld and takes longest.
set -euo pipefail
usage() {
  echo "usage: $0 [--cpu-online]" >&2
  exit 2
}
cpu_online=0
for arg in "$@"; do
  case "$arg" in
    --cpu-online) cpu_online=1 ;;
    *) usage ;;
  esac
done
output=unkernel.wasm
patches=
if [ "$cpu_online" = 1 ]; then
  output=unkernel-cpu-online.wasm
  patches=third_party/unkernel/kernel/experiments/fabric-cpu-online.patch
fi
root="$(cd "$(dirname "$0")/.." && pwd)"
export OUTPUT="$output" CPU_ONLINE="$cpu_online"
export KERNEL_PATCHES="$patches"
exec bash "$root/scripts/build-kernel-common.sh"
