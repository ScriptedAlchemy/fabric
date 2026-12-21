#!/bin/sh
# Assemble a serial command guest using static ARM64 BusyBox (busybox-static on Debian).
set -eu
if [ "$#" -lt 2 ] || [ "$#" -gt 3 ]; then
    echo "usage: $0 STATIC_ARM64_BUSYBOX OUTPUT.cpio.gz [COHERENT_GUEST_PROBE]" >&2
    exit 2
fi
case "$(LC_ALL=C file -bL -- "$1")" in
    *"ARM aarch64"*"statically linked"*|*"ARM aarch64"*"static-pie linked"*) ;;
    *) echo "expected a static ARM64 BusyBox executable" >&2; exit 2 ;;
esac
stage=$(mktemp -d)
root=$stage/root
trap 'rm -r -- "$stage"' EXIT
mkdir -p "$root/bin" "$root/sbin" "$root/dev" "$root/proc" "$root/sys" "$root/tmp"
install -m 755 "$1" "$root/bin/busybox"
ln -s busybox "$root/bin/sh"
if [ "$#" -eq 3 ]; then install -m 755 "$3" "$root/bin/coherent-guest-probe"; fi
cat >"$root/init" <<'INIT'
#!/bin/sh
/bin/busybox mount -t proc proc /proc
/bin/busybox mount -t sysfs sysfs /sys
/bin/busybox mount -t devtmpfs devtmpfs /dev
/bin/busybox --install -s /bin
exec </dev/ttyAMA0
stty -echo
echo FABRIC_COMMAND_READY
if IFS= read -r token && IFS= read -r command; then
    sh -c "$command" </dev/null
    rc=$?
    printf '\n%s=%d\n' "$token" "$rc"
fi
/bin/poweroff -f
INIT
chmod 755 "$root/init"
(cd "$root" && find . -exec touch -h -d @0 {} + && find . -print | LC_ALL=C sort | cpio --quiet --reproducible -o -H newc --owner=0:0) >"$stage/shell.cpio"
gzip -n -9 -c "$stage/shell.cpio" >"$2"
