#!/bin/sh
set -eu
IFS= read -r origin < /proc/sys/kernel/random/boot_id
echo "origin_id=$origin"
work=$(mktemp -d /work/teardown.XXXXXXXX)
mode=${SPAN_CASE:-}

# Use a quiet process so this measures disconnect cleanup, not output contention.
# shellcheck disable=SC2016
FABRIC_SPAN=$mode /bin/sh -ec '
  IFS= read -r boot < /proc/sys/kernel/random/boot_id
  printf "%s %s\n" "$$" "$boot" > "$1/starting"
  mv "$1/starting" "$1/ready"
  while :; do sleep .1; done
' target "$work" </dev/null &
stub=$!
while [ ! -f "$work/ready" ]; do sleep .05; done
read -r target subject < "$work/ready"
kill -KILL "$stub"
status=0
wait "$stub" || status=$?
[ "$status" = 137 ]
echo "subject_id=$subject target_pid=$target local_pid=$stub"

if [ "$mode" = remote ]; then
  [ "$subject" != "$origin" ]
else
  [ "$subject" = "$origin" ] && [ "$target" = "$stub" ]
fi
# Check on the same kernel and wait for disappearance, not for a fixed delay.
# shellcheck disable=SC2016
FABRIC_SPAN=$mode /bin/sh -ec '
  IFS= read -r boot < /proc/sys/kernel/random/boot_id
  [ "$boot" = "$2" ]
  while [ -e "/proc/$1" ]; do sleep .05; done
  echo "target_reaped_on=$boot"
' reaper "$target" "$subject" </dev/null
