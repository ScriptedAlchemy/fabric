#!/usr/bin/env bash
# Build kernels for the quarantined distributed-guest experiments.
# KERNEL_OUT and KERNEL_VOLUME have the same meaning as in the public builder.
set -euo pipefail
usage() {
  echo "usage: $0 [--fabric-group|--numa|--numa-locality|--numa-residency|--numa-residency-memory64|--numa-memory64] [--cpu-online]" >&2
  exit 2
}
flavor="" cpu_online=0
for arg in "$@"; do
  case "$arg" in
    --cpu-online) cpu_online=1 ;;
    --fabric-group|--numa|--numa-residency|--numa-residency-memory64|--numa-locality|--numa-memory64)
      [ -z "$flavor" ] || usage
      flavor="$arg" ;;
    *) usage ;;
  esac
done
[ -n "$flavor" ] || usage
case "$flavor" in
  --fabric-group) base=unkernel-fabric-group.wasm ;;
  --numa) base=unkernel-numa.wasm ;;
  --numa-residency-memory64) base=unkernel-numa-residency-memory64.wasm ;;
  --numa-residency) base=unkernel-numa-residency.wasm ;;
  --numa-locality) base=unkernel-numa-locality.wasm ;;
  --numa-memory64) base=unkernel-numa-memory64.wasm ;;
esac

# Keep this order in sync with the experiment series. Several patches depend
# on definitions introduced by an earlier patch.
patches=(
  lab/kernel/experiments/fabric-numa.patch
  lab/kernel/experiments/fabric-stack-page.patch
  lab/kernel/experiments/fabric-numa-distance.patch
  lab/kernel/experiments/fabric-page-what.patch
  lab/kernel/experiments/fabric-task-unit.patch
  lab/kernel/experiments/fabric-boot-units.patch
)
bundle_fabric_memory=1
fabric_memory64=0
write_map=0
case "$flavor" in
  --numa-locality|--numa-residency|--numa-residency-memory64|--fabric-group)
    patches+=(lab/kernel/experiments/fabric-wasi-locality.patch)
    write_map=1 ;;
esac
case "$flavor" in
  --numa-residency|--numa-residency-memory64|--fabric-group)
    patches+=(
      lab/kernel/experiments/fabric-residency.patch
      lab/kernel/experiments/fabric-fault-locality.patch
      lab/kernel/experiments/fabric-unit-memory.patch
      lab/kernel/experiments/fabric-fork-spill.patch
      lab/kernel/experiments/fabric-thread-home.patch
      lab/kernel/experiments/fabric-fill-first.patch
      lab/kernel/experiments/fabric-spill-cost.patch
      lab/kernel/experiments/fabric-shared-words.patch
      lab/kernel/experiments/fabric-place-log.patch
    ) ;;
esac
case "$flavor" in
  --fabric-group) patches+=(lab/kernel/experiments/fabric-member-pages.patch) ;;
  --numa-memory64) bundle_fabric_memory=0 ;;
  --numa-residency-memory64) fabric_memory64=1 ;;
esac
output="$base"
if [ "$cpu_online" = 1 ]; then
  output="${base%.wasm}-cpu-online.wasm"
  patches+=(third_party/unkernel/kernel/experiments/fabric-cpu-online.patch)
fi
root="$(cd "$(dirname "$0")/../.." && pwd)"
export BASE="$base" OUTPUT="$output" CPU_ONLINE="$cpu_online"
export KERNEL_PATCHES="${patches[*]}" BUNDLE_FABRIC_MEMORY="$bundle_fabric_memory"
export FABRIC_MEMORY64="$fabric_memory64" WRITE_MAP="$write_map"
exec bash "$root/scripts/build-kernel-common.sh"
