#!/bin/bash
set -euo pipefail
[[ $# == 2 ]] || { echo "usage: $0 promotion|pressure|reclaim kernel-image" >&2; exit 2; }
src=$(cd "$(dirname "$0")" && pwd)
kernel=$(realpath "$2")
case $1 in
promotion|pressure|reclaim) ;;
*) echo "unknown experiment: $1" >&2; exit 2 ;;
esac
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
cd "$work"
mkdir -p fs/bin fs/sys fs/dev fs/proc
cp "${BUSYBOX:-/usr/bin/busybox}" fs/bin/busybox
ln -s busybox fs/bin/sh
echo "$1" > fs/variant
install -m 755 "$src/init" fs/init
gcc -static -O2 -o fs/probe "$src/probe.c"
(cd fs && find . -print0 | cpio --null -o -H newc --quiet) | gzip -1 > initrd.gz
sha256sum "$kernel"
for mode in off on; do
  timeout 180 qemu-system-x86_64 -enable-kvm -machine q35,hmat=on -cpu host -smp 2 -m 1536M -object memory-backend-ram,id=fast,size=512M -object memory-backend-ram,id=slow,size=1024M -numa node,nodeid=0,cpus=0-1,memdev=fast -numa node,nodeid=1,memdev=slow,initiator=0 -numa hmat-lb,initiator=0,target=0,hierarchy=memory,data-type=access-latency,latency=90 -numa hmat-lb,initiator=0,target=1,hierarchy=memory,data-type=access-latency,latency=350 -numa hmat-lb,initiator=0,target=0,hierarchy=memory,data-type=access-bandwidth,bandwidth=40G -numa hmat-lb,initiator=0,target=1,hierarchy=memory,data-type=access-bandwidth,bandwidth=8G -kernel "$kernel" -initrd initrd.gz -append "console=ttyS0 quiet panic=-1 nokaslr tier=$mode" -nographic -no-reboot -nic none > "$mode.log" 2>&1 || { cat "$mode.log"; exit 1; }
  cat "$mode.log"
  grep -q "^DATA_OK" "$mode.log"
  grep -q "^PROBE_EXIT 0" "$mode.log"
done
