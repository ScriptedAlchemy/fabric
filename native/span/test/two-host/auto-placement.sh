#!/bin/sh
set -eu
IFS= read -r origin < /proc/sys/kernel/random/boot_id
echo "origin_id=$origin"

# Keep the first processes alive while the rest exec, so placement depends on load rather than machine speed.
work=$(mktemp -d /work/auto.XXXXXXXX)
trap 'touch "$work/release"' EXIT
pids=
for i in $(seq 12); do
  # shellcheck disable=SC2016
  /bin/sh -ec '
    IFS= read -r boot < /proc/sys/kernel/random/boot_id
    printf "%s\n" "$boot" > "$1/$2.tmp"
    mv "$1/$2.tmp" "$1/$2.ready"
    while [ ! -e "$1/release" ]; do sleep .05; done
  ' worker "$work" "$i" </dev/null &
  pids="$pids $!"
done
for i in $(seq 12); do
  while [ ! -f "$work/$i.ready" ]; do sleep .05; done
done
touch "$work/release"
for pid in $pids; do wait "$pid"; done

local=0 remote=0 peer=
for i in $(seq 12); do
  IFS= read -r boot < "$work/$i.ready"
  if [ "$boot" = "$origin" ]; then
    local=$((local + 1))
  else
    [ -z "$peer" ] || [ "$peer" = "$boot" ]
    peer=$boot
    remote=$((remote + 1))
  fi
done
echo "local=$local remote=$remote peer_id=$peer"
if [ "${SPAN_CASE:-}" = auto ]; then
  [ "$local" -ge 5 ] && [ "$remote" -gt 0 ]
else
  [ "$local" = 12 ]
fi
