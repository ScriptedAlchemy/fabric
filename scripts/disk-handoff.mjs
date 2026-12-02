import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  bundledBoot,
  bundledKernelUrl,
  createImageFromKwsparse,
  createKernel,
  fetchDistro,
} from "unkernel/node";

const [mode, path, marker] = process.argv.slice(2);
assert.ok(mode === "write" || mode === "read", "Expected write or read");
assert.ok(path && marker, "Expected a disk path and marker");

if (mode === "write") {
  const kernel = await WebAssembly.compile(await readFile(bundledKernelUrl));
  const template = bundledBoot(kernel).datadisk;
  assert.ok(template, "Expected a bundled data disk template");
  await createImageFromKwsparse(path, template);
}

const vm = await createKernel({
  distro: await fetchDistro("alpine"),
  worker: true,
  disks: [{ kind: "file", path }],
});

try {
  const mounts = await vm.exec("cat", ["/proc/self/mountinfo"]);
  assert.equal(mounts.exitCode, 0, mounts.stderr);
  assert.match(mounts.stdout, /\/data .* - ext4 /);

  const result = mode === "write"
    ? await vm.exec("sh", ["-c", 'printf "%s\\n" "$1" > /home/user/unkernel-transfer-probe', "sh", marker])
    : await vm.exec("cat", ["/home/user/unkernel-transfer-probe"]);

  assert.equal(result.exitCode, 0, result.stderr);
  if (mode === "read") assert.equal(result.stdout, marker + "\n");
  assert.equal(await vm.sync(), true);
  vm.write("sudo poweroff\n");
  const exit = await vm.exited;
  assert.equal(exit.kind, "halt");
  assert.equal(exit.code, 0);
  console.log(`Disk ${mode} verified on ${process.platform}/${process.arch}`);
} finally {
  await vm.stop();
}
