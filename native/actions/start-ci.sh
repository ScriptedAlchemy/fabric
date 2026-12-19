#!/bin/bash
set -euo pipefail
# The work disk is private to this VM. Give disk-sensitive tests a real ext4
# directory instead of the overlay root. Drop privileges before reading stdin.
[[ ${1-} != --span ]] || { echo 'Use the standard image for Span' >&2; exit 1; }
cd /
# A provider test holds 4096 files in addition to its service descriptors.
ulimit -n 65536
device=$(grep -lx fabric-work /sys/block/vd*/serial | cut -d/ -f4)
[[ $device =~ ^vd[a-z]+$ ]]
mount -t ext4 -o nosuid,nodev "/dev/$device" /mnt
mkdir -m 1777 /mnt/runner-temp
mount --bind /mnt/runner-temp /tmp
umount /mnt
cd /tmp
exec setpriv --reuid=runner --regid=runner --init-groups --no-new-privs --bounding-set=-all /usr/local/bin/run-as-runner "$@"
