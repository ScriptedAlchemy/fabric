#!/bin/sh
set -eu
work=$(mktemp -d /tmp/hash.XXXXXX)
worker() {
    id=$1
    for round in 1 2 3 4; do
        read -r stat </proc/self/stat
        set -- $stat
        printf '%s\n' "${39}" >>"$work/cpu.$id"
        sha256sum /bin/busybox >>"$work/hash.$id" || return 1
    done
}
echo "HASH_ONLINE=$(cat /sys/devices/system/cpu/online)"
echo "HASH_BOOT=$(cat /proc/sys/kernel/random/boot_id)"
read -r start unused </proc/uptime
i=0
pids=""
while [ "$i" -lt 40 ]; do
    worker "$i" &
    pids="$pids $!"
    i=$((i + 1))
done
for pid in $pids; do wait "$pid" || exit 1; done
read -r end unused </proc/uptime
lines=$(cat "$work"/hash.* | wc -l)
[ "$lines" -eq 160 ]
set -- $(cat "$work"/hash.* | sha256sum)
printf 'HASH_RESULT %s %s %d %s\n' "$start" "$end" "$lines" "$1"
cat "$work"/cpu.* | sort -n | uniq -c | awk '{ print "HASH_CPU", $2, $1 }'
