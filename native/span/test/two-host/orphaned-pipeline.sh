#!/bin/sh
set -eu
IFS= read -r origin < /proc/sys/kernel/random/boot_id
echo "origin_id=$origin"
mode=${SPAN_CASE:-}
now() { cut -d' ' -f1 /proc/uptime; }
t0=$(now); FABRIC_SPAN=$mode /bin/true </dev/null; t1=$(now)
# shellcheck disable=SC2016
timeout -s KILL 2 /bin/sh -c '
  FABRIC_SPAN=$1 /bin/awk '"'"'BEGIN {
    getline id < "/proc/sys/kernel/random/boot_id"; print id > "/tmp/orphan.id"; close("/tmp/orphan.id")
    while (1) { print 1; fflush() }
  }'"'"' </dev/null | /bin/cat > /dev/null
' sh "$mode" || :
IFS= read -r subject < /tmp/orphan.id
orphans=$(ps -o pid,comm | awk '$2 == "awk" || $2 == "cat" { print $1 }')
[ -n "$orphans" ]
t2=$(now); FABRIC_SPAN=$mode /bin/true </dev/null; t3=$(now)
printf '%s\n' "$orphans" | while IFS= read -r pid; do kill "$pid" 2>/dev/null || :; done
echo "subject_id=$subject before=$(echo "$t1 - $t0" | bc) after=$(echo "$t3 - $t2" | bc)"
if [ "$mode" = remote ]; then [ "$subject" != "$origin" ]; else [ "$subject" = "$origin" ]; fi
