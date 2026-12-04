import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { qemuArguments, runLinuxImage, serialGuest } from "../federation/fabric/linux-image.mjs";
import { runLinuxImage as webImage } from "../federation/fabric/web.mjs";

test("native images reject distributed options before any host or image lookup", async () => {
  for (const options of [{ fabric: {} }, { hosts: 2 }, { peers: ["test"] }, { policy: {} }]) {
    await assert.rejects(runLinuxImage({ kernel: "missing", ...options }), /one local host/);
  }
  await assert.rejects(webImage({ kernel: "./Image" }), { capability: "native-linux-image" });
  await assert.rejects(runLinuxImage({ kernel: "Image", memoryMiB: 0 }), /positive integers/);
  const signal = AbortSignal.abort(new Error("cancel staging"));
  await assert.rejects(runLinuxImage({ kernel: "missing", signal }), error => error === signal.reason);
});

test("the native pair validates its 20+20 layout and staged boot image before launching", async () => {
  const member = { controller: "ssh -T test", directory: "/opt/fabric", device: "test0" };
  const options = { kernel: "Image", kvmPair: { primary: member, peer: member } };
  await assert.rejects(runLinuxImage({ ...options, cpus: 20 }), /40 vCPUs/);
  await assert.rejects(runLinuxImage({ ...options, root: "disk" }), /initramfs/);
  await assert.rejects(runLinuxImage({ ...options, kernel: "https://invalid.example/Image" }), /staged paths/);
  await assert.rejects(runLinuxImage({ ...options, kvmPair: { primary: member } }), /peer needs a controller/);
  await assert.rejects(runLinuxImage({ ...options, kvmPair: { primary: { ...member, gidIndex: -1 }, peer: member } }), /gidIndex/);
  await assert.rejects(runLinuxImage({ ...options, kvmPair: { ...options.kvmPair, numa: "yes" } }), /numa must be a boolean/);
  await assert.rejects(runLinuxImage({ ...options, memoryMiB: 128, kvmPair: { ...options.kvmPair, numa: true } }), /at least 256 MiB/);
  for (const rdmaPollUs of [-1, 101, 1.5]) {
    await assert.rejects(runLinuxImage({ ...options, kvmPair: { ...options.kvmPair, rdmaPollUs } }), /rdmaPollUs/);
  }
});

test("the federation pair launcher selects NUMA automatically and honors explicit overrides", async t => {
  const directory = await mkdtemp(join(tmpdir(), "fabric-kvm-layout-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const host = `${process.platform}-${process.arch}`;
  const native = join(directory, "native", host);
  await mkdir(native, { recursive: true });
  const launcher = fileURLToPath(new URL("../demos/cluster/native-kvm-pair.py", import.meta.url));
  // Run the real CLI option parser without contacting either provider.
  const parser = `import json, runpy
print(json.dumps(runpy.run_path(${JSON.stringify(launcher)})["options"]().numa))
`;
  const file = "parse-layout.py";
  const sha256 = createHash("sha256").update(parser).digest("hex");
  await writeFile(join(native, file), parser);
  await writeFile(join(directory, "native/manifest.json"), JSON.stringify({ [host]: { "kvm-pair-launcher": { file, sha256 } } }));

  const member = { controller: "unused", directory: "/opt/fabric", device: "test0" };
  for (const [memoryMiB, numa, expected] of [[768, undefined, true], [256, undefined, true],
    [255, undefined, false], [768, false, false], [256, true, true]]) {
    let output = "";
    const guest = await runLinuxImage({ kernel: "Image", assetBase: pathToFileURL(directory + sep), memoryMiB,
      kvmPair: { primary: member, peer: member, numa }, onConsole(bytes) { output += bytes; } });
    await guest.exited;
    assert.equal(JSON.parse(output), expected, `memory=${memoryMiB}, numa=${numa}`);
  }
});

test("KVM boots the matching CPU with a read-only raw disk and virtio console", () => {
  for (const [arch, machine] of [["x64", "q35"], ["arm64", "virt,gic-version=host"]]) {
    const path = "/tmp/image,ro=off";
    const args = qemuArguments(arch, { kernel: "/k", root: path, initrd: "/rd", append: "console=hvc0", cpus: 3, memoryMiB: 1024 });
    const arg = flag => args[args.indexOf(flag) + 1];
    assert.equal(arg("-accel"), "kvm");
    assert.equal(arg("-machine"), machine);
    assert.equal(arg("-cpu"), "host");
    assert.equal(arg("-smp"), "3");
    assert.equal(arg("-m"), "1024");
    assert.equal(arg("-initrd"), "/rd");
    assert.equal(arg("-nic"), "none");
    const image = JSON.parse(arg("-blockdev"));
    assert.deepEqual(image, { driver: "raw", "node-name": "rootdisk", "read-only": true,
      file: { driver: "file", filename: path, "read-only": true } });
  }
});

test("serial readiness handles a split byte marker, ordered input and clean guest shutdown", async () => {
  const child = spawn(process.execPath, ["-e", `process.stdout.write("RE"); process.stdin.once("data", () => {
    process.stdout.write("ADY"); process.stdin.once("data", bytes => { process.stdout.write(bytes); process.stdin.destroy() })
  })`]);
  let resolveFirst;
  const first = new Promise(resolve => { resolveFirst = resolve; });
  let output = "", cleaned = 0;
  const vm = serialGuest(child, { backend: "test", readyText: "READY", onConsole(chunk) { output += chunk; resolveFirst(); },
    async cleanup() { cleaned++; } });
  try {
    await first;
    await vm.write("continue");
    await vm.ready;
    await vm.write("hello");
    assert.deepEqual(await vm.exited, { backend: "test", exitCode: 0, signal: null });
    assert.equal(output, "READYhello");
    assert.equal(cleaned, 1);
    await assert.rejects(vm.write("late"), /closed/);
  } finally { await vm.stop(); }
});

test("native runner reaps after cancellation, boot failure and explicit stop", async () => {
  const controller = new AbortController();
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
  let clean = false;
  const vm = serialGuest(child, { backend: "test", signal: controller.signal, readyText: "never", async cleanup() { clean = true; } });
  await once(child, "spawn");
  controller.abort(new Error("caller cancelled"));
  await assert.rejects(vm.ready, error => error === controller.signal.reason);
  await assert.rejects(vm.exited, error => error === controller.signal.reason);
  assert.equal(clean, true);

  const startup = serialGuest(spawn(process.execPath, ["-e", 'process.stderr.write("bad Image");process.exit(3)']),
    { backend: "test", readyText: "ready", cleanup: async () => {} });
  await assert.rejects(startup.ready, /bad Image/);
  await assert.rejects(startup.exited, /exited with 3/);

  const held = serialGuest(spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]), { backend: "test", cleanup: async () => {} });
  await held.ready;
  await held.stop();
  await held.stop();
  assert.equal((await held.exited).signal, "SIGTERM");
});
