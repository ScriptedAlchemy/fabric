#!/bin/bash
# One guarded two-host #73 window. Run this on the Acer under guard timed.
set -euo pipefail
: "${PEER_HOST:?set PEER_HOST to the second-host SSH alias}"
: "${ACER_DIR_FILE:?set ACER_DIR_FILE to the file containing the Acer clone path}"
: "${PEER_DIR_FILE:?set PEER_DIR_FILE to the file containing the second-host clone path}"
LABEL=${1:?label}
COMMIT=${2:?old|new}
CALLS=${3:-300}
WARM=${4:-80}
SLOW_CALLS=${5:-80}
SLOW_MS=${6:-20}

ACER_DIR=$(cat "$ACER_DIR_FILE")
if [ "$COMMIT" = old ]; then ACER_DIR="$ACER_DIR-old"; fi
ACER_R=$HOME/fabric-hw/measure-peer-runtime/p73-$COMMIT-acer
GX_R=${PEER_HOME:?set PEER_HOME to the remote home directory}/fabric-hw/measure-peer-runtime/p73-$COMMIT-gx
RUN_ID="$LABEL-$COMMIT"
LOAD_FILE="$ACER_R/$RUN_ID-load.json"

{
  printf '{"runId":"%s","phase":"start","acerLoad":[' "$RUN_ID"
  uptime | sed 's/.*load average: //' | tr -d ' '
  printf '],"peerLoad":['
  ssh -o IdentityAgent=none -o BatchMode=yes "$PEER_HOST" 'uptime | sed "s/.*load average: //" | tr -d " "'
  printf '],"at":"%s"}\n' "$(date -u +%FT%TZ)"
} > "$LOAD_FILE"
TARGET=$(curl -fsS --unix-socket "$ACER_R/home/control.sock" http://localhost/ | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.stringify(JSON.parse(s).self)))')
curl -fsS --unix-socket "$ACER_R/home/control.sock" http://localhost/peer-sessions > "$ACER_R/$RUN_ID-server-before.json"
ssh -o IdentityAgent=none -o BatchMode=yes "$PEER_HOST" "mkdir -p '$GX_R'; printf '%s' '$TARGET' > '$GX_R/target.json'; chmod 600 '$GX_R/target.json'"

# Poll the exporter while the client is active. The session is idle-closed after
# the benchmark exits, so post-run snapshots alone cannot attribute counters.
(
  for i in $(seq 1 120); do
    curl -fsS --unix-socket "$ACER_R/home/control.sock" http://localhost/peer-sessions >> "$ACER_R/$RUN_ID-server-poll.jsonl" 2>/dev/null || true
    sleep 1
  done
) &
POLL_PID=$!

ssh -o IdentityAgent=none -o BatchMode=yes "$PEER_HOST" "~/fabric-hw/span-e/guard timed 'measure-peer73-$RUN_ID' -- bash -lc 'set -euo pipefail; GX_DIR=\$(cat "$PEER_DIR_FILE"); if [ \"$COMMIT\" = old ]; then GX_DIR=\$GX_DIR-old; fi; cp $PEER_HOME/fabric-hw/measure-peer-runtime/p73-new-gx/app-client.mjs \"\$GX_DIR/scripts/measure-peer-app-client.mjs\"; cd \"\$GX_DIR\"; PATH=\$HOME/fabric-hw/node/bin:\$PATH FABRIC_HOME=\"$GX_R/home\" node scripts/measure-peer-app-client.mjs --home \"$GX_R/home\" --target \"\$(cat '$GX_R/target.json')\" --local ${PEER_ADDRESS:?set PEER_ADDRESS} --addon \"\$GX_DIR/dist/node/native/linux-arm64/fabric-peer-link.node\" --calls $CALLS --warmup $WARM --slow-calls $SLOW_CALLS --slow-ms $SLOW_MS --run-id $RUN_ID --out \"$GX_R/$RUN_ID.json\"'"

scp -o IdentityAgent=none -o BatchMode=yes ""$PEER_HOST":$GX_R/$RUN_ID.json" "$ACER_R/$RUN_ID.json"
kill "$POLL_PID" 2>/dev/null || true
curl -fsS --unix-socket "$ACER_R/home/control.sock" http://localhost/peer-sessions > "$ACER_R/$RUN_ID-server-after.json"
{
  printf '{"runId":"%s","phase":"end","acerLoad":[' "$RUN_ID"
  uptime | sed 's/.*load average: //' | tr -d ' '
  printf '],"peerLoad":['
  ssh -o IdentityAgent=none -o BatchMode=yes "$PEER_HOST" 'uptime | sed "s/.*load average: //" | tr -d " "'
  printf '],"at":"%s"}\n' "$(date -u +%FT%TZ)"
} >> "$LOAD_FILE"
echo "$ACER_R/$RUN_ID.json"
echo "$LOAD_FILE"
