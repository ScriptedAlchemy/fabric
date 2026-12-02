import archive from "#service-archive";
import script from "#service-script?guest-script";
import { readAsset } from "#unkernel-fabric";
import { boot } from "../../federation/machine.mjs";

export async function install(vm) {
  const mount = await vm.mount("/payload", {
    "runtime.tgz": await readAsset(archive),
    "app": new TextEncoder().encode(script),
  }, { readOnly: true });
  try {
    const unpack = await vm.exec("sh", ["-ec", "cd / && tar -xzf /payload/runtime.tgz && cp /payload/app /runtime/app"]);
    if (unpack.exitCode !== 0) throw new Error(unpack.stderr);
  } finally {
    await mount.unmount();
  }
}

export async function start(vm) {
  await install(vm);
  const command = __PYTHON_SERVICE__
    ? "PYTHONHOME=/runtime /runtime/lib/ld-linux-aarch64.so.1 --library-path /runtime/lib /runtime/bin/python3.11 -S /runtime/app"
    : "/runtime/lib/ld-linux-aarch64.so.1 --library-path /runtime/lib /runtime/bin/node --jitless /runtime/app";
  const ready = await vm.exec("sh", ["-ec", 'mkfifo /tmp/service-ready; (exec env ' + command +
    ' </dev/null) >/tmp/service-log 2>&1 & read -r ready </tmp/service-ready; test "$ready" = ready'], { timeout: 150000 });
  if (ready.exitCode !== 0) throw new Error(ready.stderr);
  return vm;
}

export async function launch(options) {
  const vm = await boot(options);
  try {
    return await start(vm);
  } catch (error) {
    await vm.stop();
    throw error;
  }
}
