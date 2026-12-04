#!/usr/bin/env bash
# Build the UP and SMP kernels from third_party/unkernel in an arm64 Debian
# container, then bundle them with the userland of the published npm package.
#
#   scripts/build-kernel.sh            # writes build/unkernel.wasm
#   scripts/build-kernel.sh --numa     # writes build/unkernel-numa.wasm (SMP)
#   scripts/build-kernel.sh --numa-locality  # also isolates per-host WASI buffers
#   scripts/build-kernel.sh --numa-residency # also accepts soft scheduling hints from the pager
#   scripts/build-kernel.sh --numa-residency-memory64  # two-host residency hints sized to the guest RAM
#   scripts/build-kernel.sh --numa-memory64  # NUMA SMP kernel on a 64-bit Wasm memory (> 4 GiB guests)
#   scripts/build-kernel.sh [flavor] --cpu-online  # adds /proc/kw_cpu_online (late CPU bring-up) to any SMP flavor;
#                                                  # writes <flavor>-cpu-online.wasm
# Both NUMA images take kw.numa_split_cpu=<first remote CPU>.
# KERNEL_OUT=<directory> writes there instead of build/; KERNEL_VOLUME=<name> uses another Docker volume.
#
# The Linux tree needs a case-sensitive file system, so sources and the
# toolchain cache live on the Docker volume unkernel-build. The first run
# builds LLVM's wasm-ld and takes the longest; later runs reuse it.
set -euo pipefail
usage() {
  echo "usage: $0 [--fabric-group|--user-page-grants|--numa|--numa-locality|--numa-residency|--numa-residency-memory64|--numa-memory64] [--cpu-online]" >&2
  exit 2
}
flavor="" cpu_online=0
for arg in "$@"; do
  case "$arg" in
    --cpu-online) cpu_online=1 ;;
    --user-page-grants|--fabric-group|--numa|--numa-residency|--numa-residency-memory64|--numa-locality|--numa-memory64)
      [ -z "$flavor" ] || usage
      flavor="$arg" ;;
    *) usage ;;
  esac
done
case "$flavor" in
  "") base=unkernel.wasm ;;
  --user-page-grants) base=unkernel-user-page-grants.wasm ;;
  --fabric-group) base=unkernel-fabric-group.wasm ;;
  --numa) base=unkernel-numa.wasm ;;
  --numa-residency-memory64) base=unkernel-numa-residency-memory64.wasm ;;
  --numa-residency) base=unkernel-numa-residency.wasm ;;
  --numa-locality) base=unkernel-numa-locality.wasm ;;
  --numa-memory64) base=unkernel-numa-memory64.wasm ;;
esac
output="$base"
if [ "$cpu_online" = 1 ]; then
  if [ "$base" = unkernel-user-page-grants.wasm ]; then
    echo "--cpu-online needs an SMP kernel; --user-page-grants builds one CPU" >&2
    exit 2
  fi
  output="${base%.wasm}-cpu-online.wasm"
fi
root="$(cd "$(dirname "$0")/.." && pwd)"
out="${KERNEL_OUT:-$root/build}"
mkdir -p "$out"
node "$root/scripts/extract-userland.mjs" "$root/node_modules/unkernel/dist/unkernel.wasm" "$out/userland"

docker run --rm --platform linux/arm64 -e JOBS="${JOBS:-10}" -e OUTPUT="$output" -e BASE="$base" -e CPU_ONLINE="$cpu_online" -e STACK_UNIT="${STACK_UNIT:-1}" -e TASK_UNIT="${TASK_UNIT:-1}" -e BOOT_UNITS="${BOOT_UNITS:-1}" -e MM_UNIT="${MM_UNIT:-0}" -e READ_MOSTLY="${READ_MOSTLY:-0}" \
  -v "${KERNEL_VOLUME:-unkernel-build}":/work -v "$root:/lab:ro" -v "$out:/out" \
  debian:trixie bash -euxo pipefail -c '
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq --no-install-recommends ca-certificates curl gnupg git build-essential \
  cmake ninja-build flex bison bc m4 python3 perl xz-utils zstd e2fsprogs rsync \
  zlib1g-dev libelf-dev libssl-dev cpio kmod >/dev/null
curl -fsSL https://apt.llvm.org/llvm-snapshot.gpg.key | gpg --dearmor -o /usr/share/keyrings/llvm.gpg
echo "deb [signed-by=/usr/share/keyrings/llvm.gpg] https://apt.llvm.org/trixie/ llvm-toolchain-trixie-22 main" \
  > /etc/apt/sources.list.d/llvm.list
apt-get update -qq
apt-get install -y -qq --no-install-recommends clang-22 lld-22 llvm-22 >/dev/null
for t in clang clang++ ld.lld llvm-ar llvm-nm llvm-objcopy llvm-objdump llvm-ranlib llvm-readelf llvm-strip; do
  ln -sf "$(command -v $t-22)" /usr/local/bin/$t
done
if [ ! -x /work/zig/zig ]; then
  mkdir -p /work/zig
  curl -fsSL https://ziglang.org/download/0.16.0/zig-aarch64-linux-0.16.0.tar.xz | tar -xJ -C /work/zig --strip-components=1
fi
if [ ! -x /work/node/bin/node ]; then
  mkdir -p /work/node
  curl -fsSL https://nodejs.org/dist/v24.11.1/node-v24.11.1-linux-arm64.tar.xz | tar -xJ -C /work/node --strip-components=1
fi
export PATH="/work/zig:/work/node/bin:$PATH"

# The vendored tree, with vendor/ (toolchain, Linux tree, build outputs) kept
# on the volume between runs. A changed patch series needs a fresh Linux tree.
mkdir -p /work/unkernel
rsync -a --delete --exclude /vendor/ /lab/third_party/unkernel/ /work/unkernel/
cd /work/unkernel
series="$(cat kernel/patches/linux/* | sha256sum | cut -d" " -f1)"
if [ "$(cat vendor/.series 2>/dev/null)" != "$series" ]; then
  rm -rf vendor/src/linux-wasm-kernel vendor/build/kernel vendor/build/kernel-smp
  mkdir -p vendor && echo "$series" > vendor/.series
fi
kernel/build.sh toolchain
kernel/build.sh binaryen
if [ "$BASE" = unkernel-user-page-grants.wasm ]; then
  KWEMU_USER_PAGE_GRANTS=1 kernel/build.sh kernel
  node kernel/tools/bundle.mjs vendor/build/kernel/vmlinux32.wasm /out/userland/initrd.cpio.gz \
    -o "/out/$OUTPUT" --smp-cpus 1 --cmdline "$(cat /out/userland/cmdline.txt)" --datadisk /out/userland/kwdata.kwsparse.gz
  exit 0
fi
kernel/build.sh kernel
if [ "$BASE" != unkernel.wasm ] || [ "$CPU_ONLINE" = 1 ]; then
  scratch="$(mktemp -d /work/fabric-numa.XXXXXXXX)"
  src="$PWD/vendor/src/linux-wasm-kernel"
  cleanup() {
    git -C "$src" worktree remove --force "$scratch/src" || true
    rm -rf "$scratch"
  }
  trap cleanup EXIT
  git -C "$src" worktree add -q --detach "$scratch/src" HEAD
  if [ "$BASE" != unkernel.wasm ]; then
    git -C "$scratch/src" apply "$PWD/kernel/experiments/fabric-numa.patch"
    # STACK_UNIT=0 builds the control for measuring the whole-unit stack patch.
    if [ "$STACK_UNIT" != 0 ]; then git -C "$scratch/src" apply "$PWD/kernel/experiments/fabric-stack-page.patch"; fi
    git -C "$scratch/src" apply "$PWD/kernel/experiments/fabric-numa-distance.patch"
    git -C "$scratch/src" apply "$PWD/kernel/experiments/fabric-page-what.patch"
    # TASK_UNIT=0 builds the control for measuring whole-unit task structures.
    if [ "$TASK_UNIT" != 0 ]; then git -C "$scratch/src" apply "$PWD/kernel/experiments/fabric-task-unit.patch"; fi
    # BOOT_UNITS=0 builds the control for measuring unit-aligned boot allocations.
    if [ "$BOOT_UNITS" != 0 ]; then git -C "$scratch/src" apply "$PWD/kernel/experiments/fabric-boot-units.patch"; fi
    # MM_UNIT=1 adds whole-unit mm_struct, which showed no gain on the Spark pair.
    if [ "$MM_UNIT" = 1 ]; then git -C "$scratch/src" apply "$PWD/kernel/experiments/fabric-mm-unit.patch"; fi
    # READ_MOSTLY=1 adds the experiment that moves two read-mostly tables to a unit of their own.
    if [ "$READ_MOSTLY" = 1 ]; then git -C "$scratch/src" apply "$PWD/kernel/experiments/fabric-read-mostly.patch"; fi
  fi
  if [[ "$BASE" = unkernel-numa-locality.wasm || "$BASE" = unkernel-numa-residency*.wasm || "$BASE" = unkernel-fabric-group.wasm ]]; then
    git -C "$scratch/src" apply "$PWD/kernel/experiments/fabric-wasi-locality.patch"
  fi
  if [[ "$BASE" = unkernel-numa-residency*.wasm || "$BASE" = unkernel-fabric-group.wasm ]]; then
    git -C "$scratch/src" apply "$PWD/kernel/experiments/fabric-residency.patch"
    git -C "$scratch/src" apply "$PWD/kernel/experiments/fabric-fault-locality.patch"
    git -C "$scratch/src" apply "$PWD/kernel/experiments/fabric-unit-memory.patch"
    git -C "$scratch/src" apply "$PWD/kernel/experiments/fabric-fork-spill.patch"
    git -C "$scratch/src" apply "$PWD/kernel/experiments/fabric-thread-home.patch"
  fi
  if [ "$BASE" = unkernel-fabric-group.wasm ]; then
    git -C "$scratch/src" apply "$PWD/kernel/experiments/fabric-member-pages.patch"
  fi
  if [ "$CPU_ONLINE" = 1 ]; then
    git -C "$scratch/src" apply "$PWD/kernel/experiments/fabric-cpu-online.patch"
  fi
  if [ "$BASE" = unkernel-numa-residency-memory64.wasm ]; then export KCFLAGS="-DKW_FABRIC_MEMORY64"; fi
  KSRC="$scratch/src" KOUT_SMP="$scratch/smp" KW_BASE_OUT="$scratch/base" kernel/build.sh smp
  # The patched SMP kernel is bundled alone: the bundler pairs a UP kernel only with an SMP build of the same tree.
  if [ "$BASE" != unkernel.wasm ]; then grep -Fx CONFIG_NUMA=y "$scratch/smp/.config"; fi
  if [[ "$BASE" = unkernel-numa-locality.wasm || "$BASE" = unkernel-numa-residency*.wasm || "$BASE" = unkernel-fabric-group.wasm ]]; then
    cp "$scratch/smp/vmlinux.map" "/out/${OUTPUT%.wasm}.map"
  fi
  # The wasm64 vmlinux keeps 64-bit memory addressing; vmlinux32.wasm is lowered to 4 GiB.
  module="$scratch/smp/vmlinux32.wasm"
  if [[ "$BASE" = *-memory64.wasm ]]; then module="$scratch/smp/vmlinux"; fi
  node kernel/tools/bundle.mjs "$module" /out/userland/initrd.cpio.gz \
    -o "/out/$OUTPUT" --smp-cpus "$(sed -n "s/^CONFIG_NR_CPUS=//p" "$scratch/smp/.config")" --cmdline "$(cat /out/userland/cmdline.txt)" --datadisk /out/userland/kwdata.kwsparse.gz
  if [[ "$BASE" != unkernel-numa-memory64.wasm && "$BASE" != unkernel.wasm ]]; then
    node /lab/scripts/bundle-fabric-memory.mjs "/out/$OUTPUT"
  fi
  if [ "$CPU_ONLINE" = 1 ]; then node /lab/scripts/bundle-cpu-online.mjs "/out/$OUTPUT"; fi
  exit 0
fi
kernel/build.sh smp
grep "^CONFIG_NR_CPUS=" vendor/build/kernel-smp/.config
node kernel/tools/bundle.mjs vendor/build/kernel/vmlinux32.wasm /out/userland/initrd.cpio.gz \
  -o /out/unkernel.wasm --smp-cpus "$(sed -n "s/^CONFIG_NR_CPUS=//p" vendor/build/kernel-smp/.config)" --cmdline "$(cat /out/userland/cmdline.txt)" \
  --datadisk /out/userland/kwdata.kwsparse.gz --smp vendor/build/kernel-smp/vmlinux32.wasm
'
echo "Built $out/$output"
