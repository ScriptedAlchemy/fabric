set -eu
dd if=/dev/zero of=/tmp/zero4 bs=1048576 count=4 2>/dev/null
h=bb9f8df61474d25e71fa00722318cd387396ca1736605e1248821cc0de3d3af8
read -r begin rest </proc/uptime
workers=
for mask in 1 2 4 8; do
  taskset "$mask" sh -ec 'for j in 1 2 3 4 5 6 7 8; do sha256sum /tmp/zero4; done' >"/tmp/h.$mask" &
  workers="$workers $!"
done
for pid in $workers; do wait "$pid"; done
read -r end rest </proc/uptime
cat /tmp/h.1 /tmp/h.2 /tmp/h.4 /tmp/h.8 >/tmp/manifest
test "$(grep -Fxc "$h  /tmp/zero4" /tmp/manifest)" -eq 32
test "$(wc -l </tmp/manifest)" -eq 32
echo "HASH_SECONDS $(awk -v a="$begin" -v b="$end" 'BEGIN {printf "%.2f",b-a}')"
sha256sum /tmp/manifest
