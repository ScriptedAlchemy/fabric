#!/bin/bash
set -euo pipefail

export FABRIC_SPAN=local
read -r origin </proc/sys/kernel/random/boot_id
printf 'Parser tests on origin %s\n' "$origin"
node --test packages/contract/test/parsers.test.ts &
local_tests=$!

status=0
(
  # Runner.Worker can leave descriptors open in a shell step. The peer needs
  # only standard streams. Close the others in this child before placement.
  for path in /proc/self/fd/*; do
    fd=${path##*/}
    if (( fd > 2 )); then exec {fd}>&-; fi
  done
  exec env -i PATH="$PATH" HOME=/tmp CI=true FABRIC_SPAN=remote /bin/bash -ec '
  export FABRIC_SPAN=local
  read -r peer </proc/sys/kernel/random/boot_id
  if [[ "$peer" == "$1" ]]; then
    echo "Span did not dispatch the peer tests to another guest" >&2
    exit 1
  fi
  printf "Peer protocol tests on guest %s\n" "$peer"
  exec node --test packages/contract/test/peer.test.ts
' bash "$origin"
) </dev/null || status=$?
wait "$local_tests" || status=$?
exit "$status"
