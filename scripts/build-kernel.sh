#!/usr/bin/env bash
# Build the UP and SMP kernels from third_party/unkernel in an arm64 Debian
# container, then bundle them with the userland of the published npm package.
#
#   scripts/build-kernel.sh            # writes build/unkernel.wasm
#
# The Linux tree needs a case-sensitive file system, so sources and the
# toolchain cache live on the Docker volume unkernel-build. The first run
# builds LLVM's wasm-ld and takes the longest; later runs reuse it.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
mkdir -p "$root/build"
node "$root/scripts/extract-userland.mjs" "$root/node_modules/unkernel/dist/unkernel.wasm" "$root/build/userland"

docker run --rm --platform linux/arm64 -e JOBS="${JOBS:-10}" \
  -v unkernel-build:/work -v "$root:/lab:ro" -v "$root/build:/out" \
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
kernel/build.sh kernel
kernel/build.sh smp
grep "^CONFIG_NR_CPUS=" vendor/build/kernel-smp/.config
node kernel/tools/bundle.mjs vendor/build/kernel/vmlinux32.wasm /out/userland/initrd.cpio.gz \
  -o /out/unkernel.wasm --cmdline "$(cat /out/userland/cmdline.txt)" \
  --datadisk /out/userland/kwdata.kwsparse.gz --smp vendor/build/kernel-smp/vmlinux32.wasm
'
echo "Built $root/build/unkernel.wasm"
