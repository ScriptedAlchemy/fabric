#!/usr/bin/env bash
set -euo pipefail
# Unmodified production Span path under properly nested host guards.
# Run this script inside origin host's `guard timed`; it acquires peer's window with
# stdin-held cat and closes that holder when the run exits.
label=${1:-oversub-100}
dir=$(cat /tmp/measure-span-acer-dir)
gx=${PEER_CHECKOUT:?set PEER_CHECKOUT to the remote checkout path}
out="$dir/results/bench74-default-oversub-$label"
acer_home="$out/home-acer"
gx_home="$gx/results/bench74-homes/default-oversub-$label"
mkdir -p "$out/logs" "$acer_home"
chmod 700 "$acer_home"
export PATH="$HOME/fabric-hw/node/bin:$PATH"
export FABRIC_HOME="$acer_home"
export FABRIC_NATIVE_IMAGE_DIR="$dir/build/native-vm/arm64"
cli="$dir/packages/cli/dist/cli/main.mjs"
acer_name="os74a-$label"
gx_name="os74b-$label"
fabric="os74-$label"
fifo="$out/gx-holder.fifo"
rm -f "$fifo"
mkfifo "$fifo"
exec 3<>"$fifo"
acer_pid=""
gx_holder_pid=""
gx_join_pid=""
cleanup() {
  set +e
  [ -n "$acer_pid" ] && kill -TERM "$acer_pid" 2>/dev/null
  [ -n "$gx_join_pid" ] && kill -TERM "$gx_join_pid" 2>/dev/null
  [ -n "$gx_holder_pid" ] && kill -TERM "$gx_holder_pid" 2>/dev/null
  exec 3>&- 2>/dev/null
  ssh -o IdentityAgent=none -o BatchMode=yes peer-host "pkill -TERM -f '$gx_name' 2>/dev/null; pkill -KILL -f '$gx_name' 2>/dev/null; pkill -TERM -f 'guard timed $label-gx' 2>/dev/null; rm -f ~/fabric-hw/span-e/TIMING" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM HUP
node "$cli" up --fabric-name "$fabric" --name "$acer_name" --listen "${ORIGIN_ADDRESS:?set ORIGIN_ADDRESS}:0" --no-announce >"$out/logs/acer.log" 2>&1 &
acer_pid=$!
for i in $(seq 1 180); do
  grep -q '^Fabric .* at https://' "$out/logs/acer.log" && break
  kill -0 "$acer_pid" 2>/dev/null || { cat "$out/logs/acer.log"; exit 1; }
  sleep .5
done
invite="$out/invite.json"
node "$cli" invite --out "$invite" >/dev/null
scp -o IdentityAgent=none -o BatchMode=yes "$invite" "peer-host:$gx/$label-invite.json" >/dev/null
ssh -o IdentityAgent=none -o BatchMode=yes peer-host "mkdir -p '$gx_home'; chmod 700 '$gx_home'"
ssh -o IdentityAgent=none -o BatchMode=yes peer-host '$HOME/fabric-hw/span-e/guard timed '"$label"'-gx -- cat >/dev/null' <&3 >"$out/logs/gx-holder.log" 2>&1 &
gx_holder_pid=$!
for i in $(seq 1 120); do
  ssh -o IdentityAgent=none -o BatchMode=yes peer-host "grep -q '$label-gx' ~/fabric-hw/span-e/TIMING" 2>/dev/null && break
  sleep .25
done
ssh -o IdentityAgent=none -o BatchMode=yes peer-host "cat ~/fabric-hw/span-e/TIMING" | grep -q "$label-gx"
ssh -o IdentityAgent=none -o BatchMode=yes peer-host "export PATH=\$HOME/fabric-hw/node/bin:\$PATH FABRIC_HOME='$gx_home' FABRIC_NATIVE_IMAGE_DIR='$gx/build/native-vm/arm64'; cd '$gx'; exec node packages/cli/dist/cli/main.mjs join --invite-file '$gx/$label-invite.json' --name '$gx_name' --listen ${PEER_ADDRESS:?set PEER_ADDRESS}:0 --no-announce" >"$out/logs/gx-join.log" 2>&1 &
gx_join_pid=$!
for i in $(seq 1 240); do
  grep -q '^Fabric .* at https://' "$out/logs/gx-join.log" && break
  kill -0 "$gx_join_pid" 2>/dev/null || { cat "$out/logs/gx-join.log"; exit 1; }
  sleep .5
done
# 100 CPU-bound children exceed 20 origin vCPUs. The root waits long enough for
# placement, then terminates the children. This is inline because $out is host-only.
workload='i=0; while [ "$i" -lt 100 ]; do timeout 25 sha256sum /dev/zero >/dev/null 2>&1 & i=$((i+1)); done; sleep 20; pkill -TERM -f "sha256sum /dev/zero" 2>/dev/null || true; wait; exit 0'

record="$out/processes.jsonl"
set +e
node "$cli" span \
  --provider "$acer_name" --provider "$gx_name" --origin "$acer_name" \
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
