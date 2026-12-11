#!/bin/bash
set -euo pipefail
: "${PEER_HOST:?set PEER_HOST to the second-host SSH alias}"
: "${ACER_DIR_FILE:?set ACER_DIR_FILE to the file containing the Acer clone path}"
: "${PEER_DIR_FILE:?set PEER_DIR_FILE to the file containing the second-host clone path}"
LABEL=${1:?label}
COMMIT=${2:?old|new}
COLD_SECONDS=${3:-12}
HOT_OPS=${4:-256}

ACER_R=$HOME/fabric-hw/measure-peer-runtime/native68-$COMMIT-acer
GX_R=${PEER_HOME:?set PEER_HOME to the remote home directory}/fabric-hw/measure-peer-runtime/native68-$COMMIT-gx
RUN_ID="$LABEL-$COMMIT"
EXPORT=native68
[ "$COMMIT" = old ] && EXPORT=native68old
GX_ID=$(ssh -o IdentityAgent=none "$PEER_HOST" "curl -fsS --unix-socket '$GX_R/home/control.sock' http://localhost/ | PATH=\$HOME/fabric-hw/node/bin:\$PATH node -e 'let s=\"\";process.stdin.on(\"data\",d=>s+=d).on(\"end\",()=>console.log(JSON.parse(s).self.id))'")

{
  printf '{"runId":"%s","phase":"start","acerLoad":[' "$RUN_ID"
  uptime | sed 's/.*load average: //' | tr -d ' '
  printf '],"gxLoad":['
  ssh -o IdentityAgent=none "$PEER_HOST" 'uptime | sed "s/.*load average: //" | tr -d " "'
  printf '],"at":"%s"}\n' "$(date -u +%FT%TZ)"
} > "$ACER_R/$RUN_ID-load.json"

# Evict only this run's cold files after fsync. This is the no-sudo cold-cache method.
"$HOME/fabric-hw/measure-peer-runtime/measure-peer-evict" "$ACER_R"/export/cold-*.bin
curl -fsS --unix-socket "$ACER_R/home/control.sock" http://localhost/peer-sessions > "$ACER_R/$RUN_ID-before.json"
(
  for i in $(seq 1 300); do
    snapshot=$(curl -fsS --unix-socket "$ACER_R/home/control.sock" http://localhost/peer-sessions 2>/dev/null || true)
    if [ -n "$snapshot" ] && [ "$snapshot" != '{"sessions":[]}' ]; then
      printf '%s\n' "$snapshot" >> "$ACER_R/$RUN_ID-poll.jsonl"
    fi
    sleep 1
  done
) & POLL_PID=$!

JOB_JSON=$(printf '{"isolation":"guest","command":"/work/measure-peer-mixed","args":["20","20","20","%s","%s","1","8","256"],"backend":"native-vm","cpus":20,"memoryMiB":2048,"where":{"kind":"provider","id":"%s"},"mounts":[{"export":"%s","at":"/work","mode":"rw"}]}' "$COLD_SECONDS" "$HOT_OPS" "$GX_ID" "$EXPORT")
ssh -o IdentityAgent=none "$PEER_HOST" "printf '%s\n' '$JOB_JSON' > '$GX_R/job-$RUN_ID.json'"

GX_DIR=$(ssh -o IdentityAgent=none "$PEER_HOST" 'cat "$PEER_DIR_FILE"'); [ "$COMMIT" = old ] && GX_DIR="$GX_DIR-old"
ssh -o IdentityAgent=none "$PEER_HOST" "~/fabric-hw/span-e/guard timed 'measure-peer68-$RUN_ID' -- bash -lc 'set -euo pipefail; cd \"$GX_DIR\"; PATH=\$HOME/fabric-hw/node/bin:\$PATH FABRIC_HOME='$GX_R/home' node packages/cli/dist/cli/main.mjs batch \"$GX_R/job-$RUN_ID.json\" --deadline 300s --json > \"$GX_R/$RUN_ID.jsonl\"'"

kill "$POLL_PID" 2>/dev/null || true
curl -fsS --unix-socket "$ACER_R/home/control.sock" http://localhost/peer-sessions > "$ACER_R/$RUN_ID-after.json"
{
  printf '{"runId":"%s","phase":"end","acerLoad":[' "$RUN_ID"
  uptime | sed 's/.*load average: //' | tr -d ' '
  printf '],"gxLoad":['
  ssh -o IdentityAgent=none "$PEER_HOST" 'uptime | sed "s/.*load average: //" | tr -d " "'
  printf '],"at":"%s"}\n' "$(date -u +%FT%TZ)"
} >> "$ACER_R/$RUN_ID-load.json"
scp -o IdentityAgent=none "$PEER_HOST":"$GX_R/$RUN_ID.jsonl" "$ACER_R/$RUN_ID.jsonl"
echo "$ACER_R/$RUN_ID.jsonl"
