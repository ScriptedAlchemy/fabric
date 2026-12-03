#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C
if [[ $# != 2 || $EUID != 0 || $(uname -s) != Linux ]]; then
  echo 'Usage on Linux: sudo bash prepare-desktop.sh VERIFIED-OMARCHY-4.5.0-AARCH64.iso NEW-DISK.ext4' >&2
  exit 2
fi
iso=$(realpath -e -- "$1")
target=$(realpath -e -- "$(dirname -- "$2")")/$(basename -- "$2")
[[ -f $iso && ! -e $target && ! -L $target ]] || { echo "Expected a regular ISO and a new output path" >&2; exit 1; }
work=$(mktemp -d -- "$(dirname "$target")/.omarchy.XXXXXXXX")
cleanup() {
  for dir in dest source media; do
    if mountpoint -q "$work/$dir"; then umount "$work/$dir" || return 1; fi
  done
  rm -rf -- "$work"
}
trap cleanup EXIT
mkdir "$work"/{dest,source,media}
mount -t iso9660 -o ro,loop "$iso" "$work/media"
archive="$work/media/arch/aarch64/omarchy-root.img.zst"
expected=64c292886b3b4e381106b782e9d575b3d52aeb059ff8e6318786a02aec2138b0
[[ $(awk '{print $1}' "$archive.sha256") == "$expected" ]]
printf '%s  %s\n' "$expected" "$archive" | sha256sum -c -
zstd --decompress --sparse "$archive" -o "$work/root.btrfs"
mount -t btrfs -o ro,loop,nologreplay,subvolid=256 "$work/root.btrfs" "$work/source"
truncate -s 22G "$work/desktop.ext4"
mkfs.ext4 -q -L omarchy -m 0 "$work/desktop.ext4"
mount -t ext4 -o loop "$work/desktop.ext4" "$work/dest"
if ! cp -a "$work/source/." "$work/dest/" 2>"$work/copy.log"; then
  cat "$work/copy.log" >&2
  # Some container kernels cannot reproduce this default TPM ACL on ext4.
  [[ $(cat "$work/copy.log") == "cp: preserving permissions for '$work/dest/./var/lib/tpm2-tss/system/keystore': Operation not supported" ]]
fi
for f in etc/os-release usr/bin/{Hyprland,omarchy,bash} etc/skel/.config/hypr/hyprland.lua; do
  cmp "$work/source/$f" "$work/dest/$f"
done
umount "$work/dest"
chmod 644 "$work/desktop.ext4"
ln -T -- "$work/desktop.ext4" "$target"
