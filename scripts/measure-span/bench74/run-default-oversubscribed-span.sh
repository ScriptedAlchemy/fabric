#!/usr/bin/env bash
set -euo pipefail
# Unmodified production Span path under properly nested host guards.
# Run this script inside origin host's `guard timed`; it acquires peer's window with
# stdin-held cat and closes that holder when the run exits.
label=${1:-oversub-100}
dir=$(cd "$(dirname "$0")/../../.." && pwd)
host=${PEER_SSH:?set PEER_SSH to the trusted SSH host}
guard=${PEER_GUARD_DIR:?set PEER_GUARD_DIR to the directory containing guard and TIMING}
peer=${PEER_CHECKOUT:?set PEER_CHECKOUT to the remote checkout path}
[[ $label =~ ^[a-zA-Z0-9_-]+$ && $host =~ ^[a-zA-Z0-9_][a-zA-Z0-9_.@-]*$ ]] || exit 2
[[ $peer =~ ^/[a-zA-Z0-9_./-]+$ && $guard =~ ^/[a-zA-Z0-9_./-]+$ ]] || exit 2
[[ ${PEER_ADDRESS:?set PEER_ADDRESS} =~ ^[a-zA-Z0-9_.-]+$ ]] || exit 2
out="$dir/results/bench74-default-oversub-$label"
origin_home="$out/home-origin"
peer_home="$peer/results/bench74-homes/default-oversub-$label"
mkdir -p "$out/logs" "$origin_home"
chmod 700 "$origin_home"
export FABRIC_HOME="$origin_home"
export FABRIC_NATIVE_IMAGE_DIR="$dir/build/native-vm/arm64"
cli="$dir/packages/cli/dist/cli/main.mjs"
origin_name="os74a-$label"
peer_name="os74b-$label"
fabric="os74-$label"
fifo="$out/peer-holder.fifo"
rm -f "$fifo"
mkfifo "$fifo"
exec 3<>"$fifo"
origin_pid=""
peer_holder_pid=""
peer_join_pid=""
cleanup() {
  set +e
  [ -n "$origin_pid" ] && kill -TERM "$origin_pid" 2>/dev/null
  [ -n "$peer_join_pid" ] && kill -TERM "$peer_join_pid" 2>/dev/null
  [ -n "$peer_holder_pid" ] && kill -TERM "$peer_holder_pid" 2>/dev/null
  exec 3>&- 2>/dev/null
  ssh -o IdentityAgent=none -o BatchMode=yes "$host" "pkill -TERM -f '$peer_name' 2>/dev/null; pkill -KILL -f '$peer_name' 2>/dev/null; pkill -TERM -f 'guard timed $label-peer' 2>/dev/null" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM HUP
node "$cli" up --fabric-name "$fabric" --name "$origin_name" --listen "${ORIGIN_ADDRESS:?set ORIGIN_ADDRESS}:0" --no-announce >"$out/logs/origin.log" 2>&1 &
origin_pid=$!
for i in $(seq 1 180); do
  grep -q '^Fabric .* at https://' "$out/logs/origin.log" && break
  kill -0 "$origin_pid" 2>/dev/null || { cat "$out/logs/origin.log"; exit 1; }
  sleep .5
done
invite="$out/invite.json"
node "$cli" invite --out "$invite" >/dev/null
scp -o IdentityAgent=none -o BatchMode=yes "$invite" "$host:$peer/$label-invite.json" >/dev/null
ssh -o IdentityAgent=none -o BatchMode=yes "$host" "mkdir -p '$peer_home'; chmod 700 '$peer_home'"
ssh -o IdentityAgent=none -o BatchMode=yes "$host" "'$guard/guard' timed '$label-peer' -- cat >/dev/null" <&3 >"$out/logs/peer-holder.log" 2>&1 &
peer_holder_pid=$!
for i in $(seq 1 120); do
  ssh -o IdentityAgent=none -o BatchMode=yes "$host" "grep -q '$label-peer' '$guard/TIMING'" 2>/dev/null && break
  sleep .25
done
ssh -o IdentityAgent=none -o BatchMode=yes "$host" "cat '$guard/TIMING'" | grep -q "$label-peer"
ssh -o IdentityAgent=none -o BatchMode=yes "$host" "export FABRIC_HOME='$peer_home' FABRIC_NATIVE_IMAGE_DIR='$peer/build/native-vm/arm64'; cd '$peer'; exec node packages/cli/dist/cli/main.mjs join --invite-file '$peer/$label-invite.json' --name '$peer_name' --listen ${PEER_ADDRESS:?set PEER_ADDRESS}:0 --no-announce" >"$out/logs/peer-join.log" 2>&1 &
peer_join_pid=$!
for i in $(seq 1 240); do
  grep -q '^Fabric .* at https://' "$out/logs/peer-join.log" && break
  kill -0 "$peer_join_pid" 2>/dev/null || { cat "$out/logs/peer-join.log"; exit 1; }
  sleep .5
done
# 100 CPU-bound children exceed 20 origin vCPUs. The root waits long enough for
# placement, then terminates the children. This is inline because $out is host-only.
workload='i=0; while [ "$i" -lt 100 ]; do timeout 25 sha256sum /dev/zero >/dev/null 2>&1 & i=$((i+1)); done; sleep 20; pkill -TERM -f "sha256sum /dev/zero" 2>/dev/null || true; wait; exit 0'

record="$out/processes.jsonl"
set +e
node "$cli" span \
  --provider "$origin_name" --provider "$peer_name" --origin "$origin_name" \
  --backend native-vm --cpus 20 --memory-mib 4096 --deadline 120s \
  --record "$record" \
  -- /bin/sh -c "$workload" >"$out/logs/span.out" 2>"$out/logs/span.err"
rc=$?
set -e
echo "$rc" >"$out/span.exit"
echo "$label rc=$rc"
cleanup
trap - EXIT INT TERM HUP
exit "$rc"
