#!/bin/sh
set -eu
IFS= read -r origin < /proc/sys/kernel/random/boot_id
echo "origin_id=$origin"
N=200000
start=$(cut -d' ' -f1 /proc/uptime)
actual=$(FABRIC_SPAN=${SPAN_CASE:-} /bin/awk -v n="$N" 'BEGIN {
  getline id < "/proc/sys/kernel/random/boot_id"; print id > "/tmp/line-output.id"; close("/tmp/line-output.id")
  for (i = 0; i < n; i++) { print i; fflush() } }' </dev/null | sha256sum)
end=$(cut -d' ' -f1 /proc/uptime)
expected=$(/bin/awk -v n="$N" 'BEGIN { for (i = 0; i < n; i++) print i }' | sha256sum)
IFS= read -r subject < /tmp/line-output.id
echo "subject_id=$subject writes=$N sha256=${actual%% *} seconds=$(echo "$end - $start" | bc)"
[ "$actual" = "$expected" ]
if [ "${SPAN_CASE:-}" = remote ]; then [ "$subject" != "$origin" ]; else [ "$subject" = "$origin" ]; fi
