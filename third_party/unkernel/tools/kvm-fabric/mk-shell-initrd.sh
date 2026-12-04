#!/bin/sh
# Assemble a serial shell using an existing static ARM64 BusyBox (busybox-static on Debian).
set -eu
if [ "$#" -ne 2 ]; then
    echo "usage: $0 STATIC_ARM64_BUSYBOX OUTPUT.cpio.gz" >&2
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
cat >"$root/init" <<'INIT'
#!/bin/sh
/bin/busybox mount -t proc proc /proc
/bin/busybox mount -t sysfs sysfs /sys
/bin/busybox mount -t devtmpfs devtmpfs /dev
/bin/busybox --install -s /bin
echo FABRIC_SHELL_READY
/bin/setsid /bin/cttyhack /bin/sh -i
/bin/poweroff -f
INIT
chmod 755 "$root/init"
(cd "$root" && find . -exec touch -h -d @0 {} + && find . -print | LC_ALL=C sort | cpio --quiet --reproducible -o -H newc --owner=0:0) >"$stage/shell.cpio"
gzip -n -9 -c "$stage/shell.cpio" >"$2"
