#!/bin/sh
set -eu

mount -t proc proc /proc
mount -t sysfs sysfs /sys
mountpoint -q /dev || mount -t devtmpfs devtmpfs /dev
mount -t tmpfs -o size=3g tmpfs /tmp
mkdir -p /tmp/overlay /tmp/overlay-work
mount -t overlay overlay -o lowerdir=/bench/sentry,upperdir=/tmp/overlay,workdir=/tmp/overlay-work /bench/sentry
cd /bench/sentry

status=0
/usr/local/bin/node .fabric-measure.mjs serial parallel parallel serial || status=$?
echo "FABRIC_SENTRY_VM_EXIT=$status"
# The root disk is read-only and all generated output is in tmpfs.
echo o >/proc/sysrq-trigger
exec sleep infinity
