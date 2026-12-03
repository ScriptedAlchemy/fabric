import { boot } from "../../federation/machine.mjs";

export const isoUrl = "https://iso.omarchy.org/omarchy-4.5.0-aarch64.iso";
const root = "/mnt/omarchy-installer";

export async function launch({ iso = isoUrl, signal } = {}) {
  const disk = typeof iso === "string" && /^https?:\/\//.test(iso)
    ? { kind: "http", url: iso, prefetch: false, chunkSize: 65536 }
    : { kind: "file", path: iso };
  const vm = await boot({ cpus: 1, memoryMiB: 256, disks: [{ ...disk, readOnly: true }], signal });
  try {
    const setup = await vm.exec("sh", ["-ec", `
      mkdir -p /mnt/omarchy-media ${root}
      mount -t iso9660 -o ro /dev/wda /mnt/omarchy-media
      mount -t squashfs -o loop,ro /mnt/omarchy-media/arch/aarch64/airootfs.sfs ${root}
      chroot ${root} /usr/bin/bash --noprofile --norc -ec '
        . /etc/os-release
        [[ $ID == omarchy && $BUILD_ID == 4.5.0 && $(uname -m) == aarch64 ]] &&
          test -x /usr/local/bin/omarchy-iso-install || { echo "Expected Omarchy 4.5.0 ARM installer" >&2; exit 1; }
      '
    `], { user: "root", signal });
    if (setup.exitCode !== 0) throw new Error(setup.stderr || "Failed to mount the Omarchy installer");
    return vm;
  } catch (error) {
    await vm.stop();
    throw error;
  }
}

export function shell(vm, args, options) {
  return vm.exec("chroot", [root, "/usr/bin/bash", "--noprofile", "--norc", ...args], { ...options, user: "root" });
}

export { launchDesktop } from "./desktop.mjs";
export { domButtonToLinux, domCodeToLinux } from "unkernel";
