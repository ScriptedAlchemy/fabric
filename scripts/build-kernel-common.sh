#!/usr/bin/env bash
# Shared Docker build body. Callers select the output and an ordered patch list.
set -euo pipefail
: "${BASE:?}" "${OUTPUT:?}" "${CPU_ONLINE:?}" "${KERNEL_PATCHES-x}"
: "${BUNDLE_FABRIC_MEMORY:?}" "${FABRIC_MEMORY64:?}" "${WRITE_MAP:?}"
root="$(cd "$(dirname "$0")/.." && pwd)"
out="${KERNEL_OUT:-$root/build}"
mkdir -p "$out"
node "$root/scripts/extract-userland.mjs" "$root/node_modules/unkernel/dist/unkernel.wasm" "$out/userland"

docker run --rm --platform linux/arm64 \
  -e JOBS="${JOBS:-10}" -e OUTPUT="$OUTPUT" -e BASE="$BASE" -e CPU_ONLINE="$CPU_ONLINE" \
  -e KERNEL_PATCHES="$KERNEL_PATCHES" -e BUNDLE_FABRIC_MEMORY="$BUNDLE_FABRIC_MEMORY" \
  -e FABRIC_MEMORY64="$FABRIC_MEMORY64" -e WRITE_MAP="$WRITE_MAP" \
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
  for patch in $KERNEL_PATCHES; do
    git -C "$scratch/src" apply "/lab/$patch"
  done
  if [ "$FABRIC_MEMORY64" = 1 ]; then export KCFLAGS="-DKW_FABRIC_MEMORY64"; fi
  KSRC="$scratch/src" KOUT_SMP="$scratch/smp" KW_BASE_OUT="$scratch/base" kernel/build.sh smp
  # The patched SMP kernel is bundled alone: the bundler pairs a UP kernel only with an SMP build of the same tree.
  if [ "$BASE" != unkernel.wasm ]; then grep -Fx CONFIG_NUMA=y "$scratch/smp/.config"; fi
  if [ "$WRITE_MAP" = 1 ]; then
    cp "$scratch/smp/vmlinux.map" "/out/${OUTPUT%.wasm}.map"
  fi
  # The wasm64 vmlinux keeps 64-bit memory addressing; vmlinux32.wasm is lowered to 4 GiB.
  module="$scratch/smp/vmlinux32.wasm"
  if [[ "$BASE" = *-memory64.wasm ]]; then module="$scratch/smp/vmlinux"; fi
  node kernel/tools/bundle.mjs "$module" /out/userland/initrd.cpio.gz \
    -o "/out/$OUTPUT" --smp-cpus "$(sed -n "s/^CONFIG_NR_CPUS=//p" "$scratch/smp/.config")" --cmdline "$(cat /out/userland/cmdline.txt)" --datadisk /out/userland/kwdata.kwsparse.gz
  if [ "$BUNDLE_FABRIC_MEMORY" = 1 ]; then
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
node kernel/tools/bundle.mjs vendor/build/kernel-smp/vmlinux /out/userland/initrd.cpio.gz \
  -o /out/unkernel-memory64.wasm --smp-cpus "$(sed -n "s/^CONFIG_NR_CPUS=//p" vendor/build/kernel-smp/.config)" \
  --cmdline "$(cat /out/userland/cmdline.txt)" --datadisk /out/userland/kwdata.kwsparse.gz
'
echo "Built $out/$OUTPUT"
