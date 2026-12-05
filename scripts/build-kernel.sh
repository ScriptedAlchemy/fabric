#!/usr/bin/env bash
# Build the local UP and SMP kernels from third_party/unkernel in an arm64
# Debian container, then bundle them with the published npm package's userland.
#
#   scripts/build-kernel.sh                    # unkernel.wasm and unkernel-memory64.wasm
#   scripts/build-kernel.sh --user-page-grants # one-CPU grant-checked kernel
#   scripts/build-kernel.sh --cpu-online       # unkernel-cpu-online.wasm
#
# KERNEL_OUT=<directory> writes there instead of build/; KERNEL_VOLUME=<name>
# uses another Docker volume. The first run builds LLVM's wasm-ld and takes longest.
set -euo pipefail
usage() {
  echo "usage: $0 [--user-page-grants] [--cpu-online]" >&2
  exit 2
}
flavor="" cpu_online=0
for arg in "$@"; do
  case "$arg" in
    --cpu-online) cpu_online=1 ;;
    --user-page-grants)
      [ -z "$flavor" ] || usage
      flavor="$arg" ;;
    *) usage ;;
  esac
done
case "$flavor" in
  "") base=unkernel.wasm ;;
  --user-page-grants) base=unkernel-user-page-grants.wasm ;;
esac
output="$base"
patches=()
bundle_fabric_memory=0
if [ "$cpu_online" = 1 ]; then
  if [ "$base" = unkernel-user-page-grants.wasm ]; then
    echo "--cpu-online needs an SMP kernel; --user-page-grants builds one CPU" >&2
    exit 2
  fi
  output="${base%.wasm}-cpu-online.wasm"
  patches+=(third_party/unkernel/kernel/experiments/fabric-cpu-online.patch)
  bundle_fabric_memory=1
fi
root="$(cd "$(dirname "$0")/.." && pwd)"
export BASE="$base" OUTPUT="$output" CPU_ONLINE="$cpu_online"
export KERNEL_PATCHES="${patches[*]}" BUNDLE_FABRIC_MEMORY="$bundle_fabric_memory"
export FABRIC_MEMORY64=0 WRITE_MAP=0
exec bash "$root/scripts/build-kernel-common.sh"
