#!/usr/bin/env bash
# Shared Docker build body. Callers select the output and an ordered patch list.
set -euo pipefail
: "${OUTPUT:?}" "${CPU_ONLINE:?}" "${KERNEL_PATCHES-x}"
root="$(cd "$(dirname "$0")/.." && pwd)"
out="$(node -p 'require("node:path").resolve(process.argv[1])' -- "${KERNEL_OUT:-$root/build}")"
if [ -L "$out" ] || [ -L "$out/userland" ]; then
  echo "Kernel output directories must not be symlinks: $out" >&2
  exit 1
fi
mkdir -p "$out"
cd "$out"
stage="$(mktemp -d .kernel-build.XXXXXXXX)"
trap 'rm -rf "$stage"' EXIT
bundles=("$OUTPUT")
if [ "$CPU_ONLINE" = 0 ]; then bundles+=(unkernel-memory64.wasm); fi

environment=(-e JOBS="${JOBS:-10}" -e OUTPUT="$OUTPUT" -e CPU_ONLINE="$CPU_ONLINE" -e KERNEL_PATCHES="$KERNEL_PATCHES" -v "$root:/lab:ro")
if docker version > /dev/null 2>&1; then
  container=(docker run --rm --platform linux/arm64 "${environment[@]}" -v "${KERNEL_VOLUME:-unkernel-build}:/work" debian:trixie)
else
  # A CI job has no Docker, and one user ID to give the build. Nothing is kept between runs.
  storage="$(mktemp -d "${TMPDIR:-/tmp}/fabric-kernel-build.XXXXXX")"
  buildah=(buildah --root "$storage/root" --runroot "$storage/run" --storage-driver overlay --storage-opt overlay.ignore_chown_errors=true)
  trap '"${buildah[@]}" unshare rm -rf "$storage/root" "$storage/run"; rm -rf "$storage" "$stage"' EXIT
  mkdir "$storage/work"
  container=("${buildah[@]}" run --isolation rootless --network host "${environment[@]}" -v "$storage/work:/work"
    "$("${buildah[@]}" from --quiet docker.io/library/debian:trixie)")
fi
"${container[@]}" bash -euxo pipefail -c '
exec {archive}>&1 1>&2
export DEBIAN_FRONTEND=noninteractive
# A build with one user ID cannot switch to another user or give files to one.
echo "APT::Sandbox::User \"root\";" > /etc/apt/apt.conf.d/sandbox
export TAR_OPTIONS=--no-same-owner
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
mkdir /out
node /lab/scripts/extract-userland.mjs /lab/node_modules/unkernel/dist/unkernel.wasm /out/userland
kwbox="$(mktemp)"
bash guest/base/kwbox.sh "$kwbox"
node /lab/scripts/replace-kwbox.mjs /out/userland/initrd.cpio.gz "$kwbox"
rm "$kwbox"
series="$(cat kernel/patches/linux/* | sha256sum | cut -d" " -f1)"
if [ "$(cat vendor/.series 2>/dev/null)" != "$series" ]; then
  rm -rf vendor/src/linux-wasm-kernel vendor/build/kernel vendor/build/kernel-smp
  mkdir -p vendor && echo "$series" > vendor/.series
fi
kernel/build.sh toolchain
kernel/build.sh binaryen
kernel/build.sh kernel
if [ "$CPU_ONLINE" = 1 ]; then
  scratch="$(mktemp -d /work/unkernel-cpu-online.XXXXXXXX)"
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
  KSRC="$scratch/src" KOUT_SMP="$scratch/smp" KW_BASE_OUT="$scratch/base" kernel/build.sh smp
  # The patched SMP kernel is bundled alone: the bundler pairs a UP kernel only with an SMP build of the same tree.
  node kernel/tools/bundle.mjs "$scratch/smp/vmlinux32.wasm" /out/userland/initrd.cpio.gz \
    -o "/out/$OUTPUT" --smp-cpus "$(sed -n "s/^CONFIG_NR_CPUS=//p" "$scratch/smp/.config")" --cmdline "$(cat /out/userland/cmdline.txt)" --datadisk /out/userland/kwdata.kwsparse.gz
  node /lab/scripts/bundle-cpu-online.mjs "/out/$OUTPUT"
else
  kernel/build.sh smp
  grep "^CONFIG_NR_CPUS=" vendor/build/kernel-smp/.config
  node kernel/tools/bundle.mjs vendor/build/kernel/vmlinux32.wasm /out/userland/initrd.cpio.gz \
    -o /out/unkernel.wasm --smp-cpus "$(sed -n "s/^CONFIG_NR_CPUS=//p" vendor/build/kernel-smp/.config)" --cmdline "$(cat /out/userland/cmdline.txt)" \
    --datadisk /out/userland/kwdata.kwsparse.gz --smp vendor/build/kernel-smp/vmlinux32.wasm
  node kernel/tools/bundle.mjs vendor/build/kernel-smp/vmlinux /out/userland/initrd.cpio.gz \
    -o /out/unkernel-memory64.wasm --smp-cpus "$(sed -n "s/^CONFIG_NR_CPUS=//p" vendor/build/kernel-smp/.config)" \
    --cmdline "$(cat /out/userland/cmdline.txt)" --datadisk /out/userland/kwdata.kwsparse.gz
fi
tar -C /out -cf - userland "$@" >&"$archive"
' -- "${bundles[@]}" | tar --no-same-owner -xf - -C "$stage"

node --input-type=module - "$stage" \
  userland/initrd.cpio.gz userland/cmdline.txt userland/kwdata.kwsparse.gz "${bundles[@]}" <<'JS'
import { lstatSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";

const [stage, ...files] = process.argv.slice(2);
const userland = "userland";
if (lstatSync(userland, { throwIfNoEntry: false })?.isSymbolicLink()) {
  throw new Error(`Kernel output directory must not be a symlink: ${userland}`);
}
mkdirSync(userland, { recursive: true });
for (const file of files) renameSync(join(stage, file), file);
JS
echo "Built $out/$OUTPUT"
