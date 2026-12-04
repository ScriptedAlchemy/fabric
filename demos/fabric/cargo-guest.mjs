// The guest side of a build from the prepared Rspack disk, shared by the scripts
// that time a build and that profile one: how the disk is mounted, and how a
// command runs inside it. The disk's root has no find or ls.
// setup takes "disk" or "tmpfs" as $1: where the empty target directory lives.
export const setup = `mkdir -p /buildroot && mount -t ext4 /dev/wda /buildroot
for fs in proc dev sys; do mount -o bind /$fs /buildroot/$fs; done
if [ "$1" = disk ]; then rm -rf /buildroot/work/tgt; mkdir -p /buildroot/work/tgt; else mkdir -p /buildroot/work/tgt && mount -t tmpfs tmpfs /buildroot/work/tgt; fi
mkdir -p /buildroot/pin && mount -t tmpfs tmpfs /buildroot/pin && cp /tmp/pin /buildroot/pin/pin`;

/** A shell line that runs `script` inside the build root; `prefix` goes before the shell (an affinity wrapper). */
export const inBuildRoot = (script, prefix = "") => `chroot /buildroot /usr/bin/env PATH=/toolchain/bin:/usr/bin:/bin HOME=/home LANG=C CARGO_HOME=/cargo CARGO_TARGET_DIR=/work/tgt CARGO_NET_OFFLINE=true CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0 CC=/usr/bin/gcc CXX=/usr/bin/g++ CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER=/usr/bin/gcc ${prefix}/bin/sh -ec '${script.replaceAll("'", "'\\''")}'`;
