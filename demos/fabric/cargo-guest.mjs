// The guest side of a build from the prepared Rspack disk, shared by the scripts
// that time a build and that profile one: how the disk is mounted, and how a
// command runs inside it. The disk's root has no find or ls.
import { inGuestRoot, mountGuestDisk, quoteShell } from "./disk-guest.mjs";

// setup takes "disk" or "tmpfs" as $1: where the empty target directory lives.
export function setupAt(device, root) {
  const target = quoteShell(`${root}/work/tgt`);
  return `${mountGuestDisk({ device, root })}
if [ "$1" = disk ]; then rm -rf ${target}; mkdir -p ${target}; else mkdir -p ${target} && mount -t tmpfs tmpfs ${target}; fi`;
}
export const setup = setupAt("/dev/wda", "/buildroot");

const env = {
  PATH: "/toolchain/bin:/usr/bin:/bin",
  HOME: "/home", LANG: "C", CARGO_HOME: "/cargo", CARGO_TARGET_DIR: "/work/tgt",
  CARGO_NET_OFFLINE: "true", CARGO_PROFILE_DEV_DEBUG: "0", CARGO_INCREMENTAL: "0",
  CC: "/usr/bin/gcc", CXX: "/usr/bin/g++", CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER: "/usr/bin/gcc",
};

/** A shell line that runs `script` inside the build root; `prefix` goes before the shell (an affinity wrapper). */
export const inBuildRoot = (script, prefix = "", root) => inGuestRoot(script, env, prefix, root);
