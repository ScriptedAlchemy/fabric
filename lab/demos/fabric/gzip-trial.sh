set -eu
set -o pipefail

out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
input=/bin/busybox
if [ "$#" -gt 0 ]; then
  dd if="$input" of="$out/input" bs="$1" count=1 2>/dev/null
  input=$out/input
fi
expected=$(sha256sum < "$input")
pids=""
for worker in 1 2 3 4 5 6 7 8; do
  (gzip -1 -c "$input" | gzip -dc | sha256sum > "$out/$worker") &
  pids="$pids $!"
done
for pid in $pids; do wait "$pid"; done
for worker in 1 2 3 4 5 6 7 8; do
  test "$(cat "$out/$worker")" = "$expected"
done
printf '8 gzip round trips verified, SHA-256 %s\n' "${expected%% *}"
