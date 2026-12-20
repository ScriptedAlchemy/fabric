#!/bin/bash
set -euo pipefail
for device in /sys/block/vd*; do
  if [[ $(<"$device/serial") == fabric-work ]]; then
    mount -t ext4 -o nodiscard "/dev/${device##*/}" /mnt
    mkdir -m 1777 /mnt/tmp
    install -o runner -g runner -m 700 -d /mnt/jobs /home/runner/_work /mnt/cache /home/runner/.cache
    mount --bind /mnt/tmp /tmp
    mount --bind /mnt/jobs /home/runner/_work
    mount --bind /mnt/cache /home/runner/.cache
    umount /mnt
    exec setpriv --reuid=runner --regid=runner --init-groups --no-new-privs -- /opt/fabric-ci/listen.sh
  fi
done
echo "No private Fabric work disk" >&2
exit 1
