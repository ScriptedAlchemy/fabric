#!/usr/bin/env bash
set -euo pipefail
cd /work/t3code/apps/web
workers="$1"
mapfile -t files </opt/vitest/expected-files
rm -f /tmp/vitest-report.json /tmp/vitest-observed.json

node ../../node_modules/vite-plus/dist/bin.js test run --project unit \
  --pool forks --maxWorkers "$workers" --no-coverage --no-sequence.shuffle \
  --no-cache --no-fsModuleCache --configLoader runner --no-color \
  --testTimeout 120000 --hookTimeout 120000 \
  --reporter default --reporter json --outputFile /tmp/vitest-report.json \
  "${files[@]}" >&2 &
runner=$!

# Count concurrent Vitest forks and unique worker PIDs. The watchdog and test
# subprocesses use other entry points. Keep these observations out of the digest.
peak=0
declare -A observed=()
while kill -0 "$runner" 2>/dev/null; do
  mapfile -t pids < <(ps -ww -eo pid=,args= | awk '/\/vitest\/dist\/workers\/forks\.js( |$)/ {print $1}')
  for pid in "${pids[@]}"; do observed["$pid"]=1; done
  if ((${#pids[@]} > peak)); then peak=${#pids[@]}; fi
  sleep 1
done
wait "$runner"
if ((peak == 0)); then
  echo "No Vitest fork processes observed in /proc" >&2
  exit 1
fi
node /opt/vitest/summarize.mjs "$workers" "$peak" "${#observed[@]}"
