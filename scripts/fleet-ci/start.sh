#!/bin/bash
set -euo pipefail
ulimit -n 65536
tr -d '-' < /proc/sys/kernel/random/boot_id > /etc/machine-id
chmod 0644 /etc/machine-id
# QEMU places its DNS forwarder and host gateway on a directly connected /24. On a Mac the resolver is the
# gateway itself, and 10.0.2.3 would be a machine on the host's network.
if [[ $(ip -4 route show default) == *" via 10.0.2.2 "* ]]; then ip route add 10.0.2.3/32 dev eth0; fi
for range in 10.0.2.0/25 10.0.2.128/25 10.0.0.0/8 100.64.0.0/10 169.254.0.0/16 172.16.0.0/12 192.168.0.0/16; do
  ip route add prohibit "$range"
done
echo 1 > /proc/sys/net/ipv6/conf/eth0/disable_ipv6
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
