archive=$1
workdir=$2
shift 2
umask 077
# Report sampled guest memory including the unpacked filesystem.
sample_memory() {
  awk '/^MemTotal:/ { total = $2 } /^MemAvailable:/ { print total - $2 }' /proc/meminfo
}
(
  peak=0
  trap 'printf "guestPeakUsedKiB=%s\n" "$peak" >&2; exit 0' TERM
  while :; do
    used=$(sample_memory)
    if [ "$used" -gt "$peak" ]; then peak=$used; fi
    sleep 1
  done
) &
sampler=$!
trap 'kill "$sampler"; wait "$sampler"' EXIT
root=$(mktemp -d /tmp/guest-suite.XXXXXXXX)
mount -t tmpfs -o mode=755 tmpfs "$root"
tar -xpf "$archive" -C "$root"
mkdir -p "$root/proc" "$root/sys" "$root/dev"
mount --bind /proc "$root/proc"
mount --bind /sys "$root/sys"
mount --rbind /dev "$root/dev"
printf '127.0.0.1 localhost\n::1 localhost\n' > "$root/etc/hosts"

status=0
chroot "$root" /usr/bin/env -i HOME=/root CI=1 LANG=C.UTF-8 \
  PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
  /bin/sh -ec 'cd "$1"; shift; exec "$@"' guest-suite "$workdir" "$@" || status=$?
exit "$status"
