#!/bin/sh
# Assemble a session guest from an ARM64 root filesystem tar that has Node on its PATH.
set -eu
if [ "$#" -ne 5 ]; then
    echo "usage: $0 ROOT.tar FABRIC_SPAN COHERENT_GUEST_SESSION STATIC_ARM64_BUSYBOX OUTPUT.cpio.gz" >&2
    exit 2
fi
for program in "$2" "$3" "$4"; do
    case "$(LC_ALL=C file -bL -- "$program")" in
        *"ARM aarch64"*"statically linked"*|*"ARM aarch64"*"static-pie linked"*) ;;
        *) echo "expected a static ARM64 executable: $program" >&2; exit 2 ;;
    esac
done
stage=$(mktemp -d)
root=$stage/root
trap 'chmod -R u+rwX -- "$stage"; rm -rf -- "$stage"' EXIT
mkdir "$root"
tar -xf "$1" --no-same-owner --exclude='dev/*' --exclude='./dev/*' -C "$root"
mkdir -p "$root/dev" "$root/proc" "$root/sys" "$root/tmp" "$root/run" "$root/workspace" "$root/.fabric"
chmod 1777 "$root/tmp"
install -m 755 "$2" "$root/.fabric/fabric-span"
install -m 755 "$3" "$root/.fabric/guest-session"
install -m 755 "$4" "$root/.fabric/busybox"
digest=$(sha256sum <"$2")
cat >"$root/init" <<INIT
#!/.fabric/busybox sh
b=/.fabric/busybox
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin HOME=/root
\$b mount -t proc proc /proc
\$b mount -t sysfs sysfs /sys
\$b mount -t cgroup2 cgroup2 /sys/fs/cgroup
\$b mount -t devtmpfs devtmpfs /dev
\$b mkdir -p /dev/shm /root /run/fabric-session/application
\$b mount -t tmpfs -o mode=1777 tmpfs /dev/shm
\$b ip link set lo up
cd /workspace
# The agent binds its exec stub here.
: >/.s
# Setup stays on the primary. The other host's CPUs join before the session program starts.
\$b taskset -p 1 \$\$ >/dev/null
\$b stty -F /dev/ttyAMA0 raw -echo
echo 0 >/proc/sys/kernel/printk
for cpu in /sys/devices/system/cpu/cpu[0-9]*/online; do echo 1 >"\$cpu" 2>/dev/null; done
echo 'FABRIC_SESSION_READY ${digest%% *}' >/dev/ttyAMA0
/.fabric/guest-session /dev/ttyAMA0 /.fabric/fabric-span member --name coherent
\$b poweroff -f
INIT
chmod 755 "$root/init"
(cd "$root" && find . -exec touch -h -d @0 {} + && find . -print | LC_ALL=C sort | cpio --quiet --reproducible -o -H newc --owner=0:0) >"$stage/session.cpio"
gzip -n -c "$stage/session.cpio" >"$5"
