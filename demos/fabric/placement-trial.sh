# Run with FABRIC_TRIAL_PLACEMENT=learned and FABRIC_TRIAL_SCRIPT set to this
# file when invoking discover.mjs. Each writer wakes eight times, then another
# process reads the file and checks its digest. Linux chooses every CPU.
set -eu
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
nodes=0
for node in /sys/devices/system/node/node[0-9]*; do
  total=$(awk '$3 == "MemTotal:" { print $4 }' "$node/meminfo")
  test "${total:-0}" -gt 0
  printf 'node %s %s %s\n' "${node##*/node}" "$(cat "$node/cpulist")" "$total"
  nodes=$((nodes + 1))
done
test "$nodes" -ge 2
printf 'before\n'
cat /proc/kwmove
workers=$((nodes * 3))
pids=""
for i in $(seq "$workers"); do
  (
    for round in $(seq 8); do
      printf 'worker %s epoch %s\n' "$i" "$round" > "$out/$i"
      dd if=/dev/zero bs=64k count=4 >> "$out/$i" 2>/dev/null
      sleep 0.1
    done
  ) &
  pids="$pids $!"
done
for pid in $pids; do wait "$pid"; done
for i in $(seq "$workers"); do
  sha256sum < "$out/$i" > "$out/$i.sha"
  printf 'worker %s %s\n' "$i" "$(cut -d ' ' -f 1 "$out/$i.sha")"
done
printf 'after\n'
cat /proc/kwmove
