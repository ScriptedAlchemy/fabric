#!/bin/sh
# One worker per supplied CPU mask. The worker receives lane, stride, then its
# original arguments. "-" leaves a lane under the guest scheduler.
set -eu
masks=$1
shift
worker=$1
shift
pids=""
lanes=0
for mask in $masks; do lanes=$((lanes + 1)); done
[ "$lanes" -gt 0 ] || exit 2
lane=0
for mask in $masks; do
  if [ "$mask" = "-" ]; then
    "$worker" "$lane" "$lanes" "$@" &
  else
    "${PIN:-taskset}" "$mask" "$worker" "$lane" "$lanes" "$@" &
  fi
  pids="$pids $!"
  lane=$((lane + 1))
done
status=0
for pid in $pids; do wait "$pid" || status=$?; done
exit "$status"
