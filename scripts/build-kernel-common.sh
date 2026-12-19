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

if [[ ${FABRIC_KERNEL_GUEST:-} == 1 ]]; then
  # The isolated CI image already contains the build toolchain.
  bash "$root/scripts/build-kernel-body.sh" "$root" "$out/$stage/work" "$out/$stage"
else
docker run --rm --platform linux/arm64 \
  -e JOBS="${JOBS:-10}" -e OUTPUT="$OUTPUT" -e CPU_ONLINE="$CPU_ONLINE" \
  -e KERNEL_PATCHES="$KERNEL_PATCHES" \
  -v "${KERNEL_VOLUME:-unkernel-build}":/work -v "$root:/lab:ro" \
  debian:trixie bash -euxo pipefail -c '
exec {archive}>&1 1>&2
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

bash /lab/scripts/build-kernel-body.sh /lab /work /out
tar -C /out -cf - userland "$@" >&"$archive"
' -- "${bundles[@]}" | tar --no-same-owner -xf - -C "$stage"
fi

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
