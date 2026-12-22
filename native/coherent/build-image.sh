#!/bin/sh
# Build the ARM64 kernel for the coherent worker from Fabric's pinned Linux source.
set -eu

if [ "$#" -ne 2 ]; then
    echo "usage: $0 LINUX_TAR_XZ OUTPUT_IMAGE" >&2
    exit 2
fi

here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
archive=$1
output=$2
expected=42d0e97a7573f377b98f372b69a71c4e7551c9694937917134f076d4961030a1
actual=$(sha256sum < "$archive")
if [ "${actual%% *}" != "$expected" ]; then
    echo "expected the Linux 7.3.10 source archive ($expected)" >&2
    exit 1
fi

stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
mkdir "$stage/linux" "$stage/out"
tar -xJf "$archive" --strip-components=1 -C "$stage/linux"
for change in "$here"/patches/*.patch; do
    patch -d "$stage/linux" --strip=1 --fuzz=0 --forward --batch < "$change"
done
cp "$here/guest-test.config" "$stage/out/.config"
make -C "$stage/linux" ARCH=arm64 O="$stage/out" olddefconfig
make -C "$stage/linux" ARCH=arm64 O="$stage/out" -j"${JOBS:-2}" Image
install -m 644 "$stage/out/arch/arm64/boot/Image" "$output"
