#!/usr/bin/env bash
set -euo pipefail
umask 022
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
root="$work/root"
mkdir -p "$root"/{bin,dev,etc,proc,root,run,sbin,sys,tmp,usr/lib}
chmod 1777 "$root/tmp"
for applet in sh cat uname; do ln -s busybox "$root/bin/$applet"; done
ln -s ../bin/busybox "$root/sbin/init"
printf '%s\n' 'root:x:0:0:root:/root:/bin/sh' 'user:x:1000:1000:user:/tmp:/bin/sh' > "$root/etc/passwd"
printf '%s\n' 'root:x:0:' 'user:x:1000:' > "$root/etc/group"
printf '%s\n' 'hvc0::respawn:/bin/sh' '::respawn:/usr/bin/kwbox tty serve' > "$root/etc/inittab"
printf '%s\n' fabrictest > "$root/usr/lib/kw-distro"
printf '%s\n' fabric-test-root > "$root/usr/lib/kw-image"

busyboxPlaceholder="$root/bin/busybox"
python3 -c 'import sys; sys.stdout.buffer.write(b"F" * (2 << 20))' > "$busyboxPlaceholder"
chmod 0755 "$busyboxPlaceholder"
find "$root" -exec touch -h -d @0 {} +
image="$work/distro-root.ext4"
uuid=2a0eb575-baf6-4a02-8bd7-1a0b27301af1
E2FSPROGS_FAKE_TIME=1 mke2fs -q -t ext4 -b 4096 -m 0 -L kwroot -O '^has_journal,^resize_inode,^flex_bg' \
  -U "$uuid" -E "root_owner=0:0,hash_seed=$uuid" -d "$root" "$image" 1024
e2fsck -fn "$image"
python3 - "$image" "$busyboxPlaceholder" <<'PY'
import sys
from pathlib import Path

assert Path(sys.argv[2]).read_bytes() in Path(sys.argv[1]).read_bytes(), "BusyBox extent is fragmented"
PY
gzip -9nc "$image" > "$here/distro-root.ext4.gz"
