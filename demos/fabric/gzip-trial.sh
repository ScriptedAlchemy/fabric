set -eu
set -o pipefail

out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
expected=$(sha256sum < /bin/busybox)
pids=""
for worker in 1 2 3 4 5 6 7 8; do
  (gzip -1 -c /bin/busybox | gzip -dc | sha256sum > "$out/$worker") &
  pids="$pids $!"
done
for pid in $pids; do wait "$pid"; done
for worker in 1 2 3 4 5 6 7 8; do
  test "$(cat "$out/$worker")" = "$expected"
done
printf '8 gzip round trips verified, SHA-256 %s\n' "${expected%% *}"
