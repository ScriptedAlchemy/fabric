#!/bin/sh
set -eu
IFS= read -r origin < /proc/sys/kernel/random/boot_id
probe() {
  FABRIC_SPAN=${SPAN_CASE:-} /bin/sh -c '
    IFS= read -r id < /proc/sys/kernel/random/boot_id
    kind=other
    [ ! -p /proc/self/fd/0 ] || kind=pipe
    [ ! -c /proc/self/fd/0 ] || kind=char
    input=eof
    if IFS= read -r line; then input=data; fi
    printf "%s %s %s %s\n" "$1" "$id" "$kind" "$input"
  ' sh "$1"
}
check() {
  printf '%s\n' "$1"
  [ "$1" = "$2 $expected $3" ]
}
echo "origin_id=$origin"
null=$(probe null </dev/null)
drained=$(printf 'x\n' | {
  IFS= read -r x
  [ "$x" = x ]
  if IFS= read -r _; then exit 1; fi
  probe drained
})
expected=$origin
if [ "${SPAN_CASE:-}" = remote ]; then
  expected=$(echo "$null" | cut -d' ' -f2)
  [ "$expected" != "$origin" ]
fi
check "$null" null "char eof"
check "$drained" drained "pipe eof"
