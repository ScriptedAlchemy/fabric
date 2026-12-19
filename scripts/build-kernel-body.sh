#!/usr/bin/env bash
# The Docker and Fabric builds share this compiler, patch and bundle sequence.
set -euo pipefail
lab="$1"
work="$2"
out="$3"
mkdir -p "$out"
# The vendored tree, with vendor/ (toolchain, Linux tree, build outputs) kept
# on the volume between runs. A changed patch series needs a fresh Linux tree.
mkdir -p "${work}/unkernel"
rsync -a --delete --exclude /vendor/ "${lab}/third_party/unkernel/" "${work}/unkernel/"
cd "${work}/unkernel"
node "${lab}/scripts/extract-userland.mjs" "${lab}/node_modules/unkernel/dist/unkernel.wasm" "${out}/userland"
kwbox="$(mktemp)"
bash guest/base/kwbox.sh "$kwbox"
node "${lab}/scripts/replace-kwbox.mjs" "${out}/userland/initrd.cpio.gz" "$kwbox"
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
  scratch="$(mktemp -d "${work}/unkernel-cpu-online.XXXXXXXX")"
  src="$PWD/vendor/src/linux-wasm-kernel"
  cleanup() {
    git -C "$src" worktree remove --force "$scratch/src" || true
    rm -rf "$scratch"
  }
  trap cleanup EXIT
  git -C "$src" worktree add -q --detach "$scratch/src" HEAD
  for patch in $KERNEL_PATCHES; do
    git -C "$scratch/src" apply "${lab}/$patch"
  done
  KSRC="$scratch/src" KOUT_SMP="$scratch/smp" KW_BASE_OUT="$scratch/base" kernel/build.sh smp
  # The patched SMP kernel is bundled alone: the bundler pairs a UP kernel only with an SMP build of the same tree.
  node kernel/tools/bundle.mjs "$scratch/smp/vmlinux32.wasm" "${out}/userland/initrd.cpio.gz" \
    -o "${out}/$OUTPUT" --smp-cpus "$(sed -n "s/^CONFIG_NR_CPUS=//p" "$scratch/smp/.config")" --cmdline "$(cat "${out}/userland/cmdline.txt")" --datadisk "${out}/userland/kwdata.kwsparse.gz"
  node "${lab}/scripts/bundle-cpu-online.mjs" "${out}/$OUTPUT"
else
  kernel/build.sh smp
  grep "^CONFIG_NR_CPUS=" vendor/build/kernel-smp/.config
  node kernel/tools/bundle.mjs vendor/build/kernel/vmlinux32.wasm "${out}/userland/initrd.cpio.gz" \
    -o "${out}/unkernel.wasm" --smp-cpus "$(sed -n "s/^CONFIG_NR_CPUS=//p" vendor/build/kernel-smp/.config)" --cmdline "$(cat "${out}/userland/cmdline.txt")" \
    --datadisk "${out}/userland/kwdata.kwsparse.gz" --smp vendor/build/kernel-smp/vmlinux32.wasm
  node kernel/tools/bundle.mjs vendor/build/kernel-smp/vmlinux "${out}/userland/initrd.cpio.gz" \
    -o "${out}/unkernel-memory64.wasm" --smp-cpus "$(sed -n "s/^CONFIG_NR_CPUS=//p" vendor/build/kernel-smp/.config)" \
    --cmdline "$(cat "${out}/userland/cmdline.txt")" --datadisk "${out}/userland/kwdata.kwsparse.gz"
fi
