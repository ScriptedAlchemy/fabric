#!/bin/sh
set -eu -o pipefail
work=${0%/*}

archive_data() {
  gzip -nc "$work/source-$1.tar"
}

case "$1" in
  boot) exec /bin/cat /proc/sys/kernel/random/boot_id ;;
  prepare)
    source=$(sha256sum < "$work/source-$2.tar")
    decoded=$(archive_data "$2" | gzip -dc | sha256sum)
    if [ "$source" != "$decoded" ]; then
      printf 'Decoded archive differs from source shard %s\n' "$2" >&2
      exit 1
    fi
    output=$(archive_data "$2" | sha256sum)
    bytes=$(archive_data "$2" | wc -c)
    printf '%s %s %s %s\n' "$2" "${source%% *}" "${output%% *}" "$bytes"
    exit 0 ;;
esac

payload() {
  case "$1" in
    stream) printf 'relay-check:%s\n' "$3"; dd if=/dev/zero bs="$5" count="$(( $4 / $5 ))" status=none ;;
    archive) archive_data "$3" ;;
    *) exit 2 ;;
  esac
}

case "$2" in
  data) payload "$@" ;;
  digest) payload "$@" | sha256sum ;;
  *) exit 2 ;;
esac
