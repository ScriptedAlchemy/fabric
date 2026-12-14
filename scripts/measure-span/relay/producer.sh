#!/bin/sh
set -eu -o pipefail
case "$1" in
  boot) exec /bin/cat /proc/sys/kernel/random/boot_id ;;
  prepare)
    archive=/dev/shm/issue59-source-$2.tar
    cp "/work/source-$2.tar" "$archive"
    source=$(sha256sum "$archive")
    gzip -nc "$archive" > "$archive.gz"
    output=$(sha256sum "$archive.gz")
    gzip -dc "$archive.gz" | sha256sum | grep -q "^${source%% *} "
    printf '%s %s %s\n' "${source%% *}" "${output%% *}" "$(wc -c < "$archive.gz")"
    rm "$archive.gz"
    exit 0 ;;
esac

payload() {
  case "$1" in
    stream) printf 'relay-check:%s\n' "$3"; dd if=/dev/zero bs="$5" count="$(( $4 / $5 ))" status=none ;;
    archive) gzip -nc "/dev/shm/issue59-source-$3.tar" ;;
    *) exit 2 ;;
  esac
}

case "$2" in
  data) payload "$@" ;;
  digest) payload "$@" | sha256sum ;;
  *) exit 2 ;;
esac
