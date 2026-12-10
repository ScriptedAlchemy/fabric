#!/bin/sh
set -eu
IFS= read -r origin < /proc/sys/kernel/random/boot_id
echo "origin_id=$origin"
# shellcheck disable=SC2016
subject='IFS= read -r id < /proc/sys/kernel/random/boot_id; echo "$id"'
# A final unread marker keeps fd 0 live during the third child, too.
got=$(printf '1\n2\n3\nend\n' | {
  for expected in 1 2 3; do
    IFS= read -r line || exit 1
    [ "$line" = "$expected" ] || exit 1
    id=$(FABRIC_SPAN=${SPAN_CASE:-} /bin/sh -c "$subject")
    printf '%s:%s\n' "$line" "$id"
  done
  IFS= read -r line && [ "$line" = end ]
})
echo "$got"
printf '1\n2\n3\n' > /tmp/stdin-want
printf '%s\n' "$got" | cut -d: -f1 | cmp /tmp/stdin-want -
printf '%s\n' "$got" | awk -F: -v origin="$origin" '$2 != origin { exit 1 }'
control=$(FABRIC_SPAN=${SPAN_CASE:-} /bin/sh -c "$subject" </dev/null)
echo "control_id=$control"
if [ "${SPAN_CASE:-}" = remote ]; then [ "$control" != "$origin" ]; else [ "$control" = "$origin" ]; fi
