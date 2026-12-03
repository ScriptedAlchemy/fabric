import { boot } from "../../federation/machine.mjs";
import { remoteBase } from "#unkernel-fabric";
import session from "./desktop-session.sh";

export async function launchDesktop({ image, width = 800, height = 600, signal } = {}) {
  if (typeof WebGL2RenderingContext === "undefined") throw new Error("The Omarchy display requires a WebGL2 browser");
  const url = new URL(image);
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("Expected an HTTP disk image");
  const vm = await boot({
    cpus: 1, memoryMiB: 1200, cmdline: "console=hvc0 rdinit=/init kw.root=base",
    display: { width, height }, gpu: true,
    gl: { module: new URL("virgl.mjs", remoteBase()).href, wasm: new URL("virgl.wasm", remoteBase()).href, eager: true },
    disks: [{ kind: "http", url: url.href, readOnly: true, chunkSize: 262144, prefetch: false }],
    signal,
  });
  const options = { user: "root", signal };
  try {
    const setup = await vm.exec("sh", ["-ec", `
      mkdir -p /mnt/lower /mnt/root /mnt/cow
      mount -t ext4 -o ro /dev/wda /mnt/lower
      mount -t tmpfs -o size=256m tmpfs /mnt/cow
      mkdir /mnt/cow/upper /mnt/cow/work
      mount -t overlay -o lowerdir=/mnt/lower,upperdir=/mnt/cow/upper,workdir=/mnt/cow/work overlay /mnt/root
      for dir in dev sys proc; do mount --rbind /$dir /mnt/root/$dir; done
      mount -t tmpfs tmpfs /mnt/root/run
      mount -t tmpfs tmpfs /mnt/root/tmp
      chmod 1777 /mnt/root/tmp
    `], options);
    if (setup.exitCode !== 0) throw new Error(setup.stderr || "Could not mount the installed Omarchy filesystem");
    const desktop = await vm.exec("chroot", ["/mnt/root", "/usr/bin/bash", "-c", session], options);
    if (desktop.exitCode !== 0) throw new Error(desktop.stderr || "Could not start the Omarchy desktop");
    return vm;
  } catch (error) {
    await vm.stop();
    throw error;
  }
}
