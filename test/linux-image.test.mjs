import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import { qemuArguments, runLinuxImage, serialGuest } from "@fabric/guest/linux-image";
import { runLinuxImage as webImage } from "@fabric/guest/web";

test("native images reject distributed options before any host or image lookup", async () => {
  for (const options of [{ fabric: {} }, { hosts: 2 }, { peers: ["test"] }, { policy: {} }, { kvmPair: {} }]) {
    await assert.rejects(runLinuxImage({ kernel: "missing", ...options }), /one local host/);
  }
  await assert.rejects(webImage({ kernel: "./Image" }), { capability: "native-linux-image" });
  await assert.rejects(runLinuxImage({ kernel: "Image", memoryMiB: 0 }), /positive integers/);
  const signal = AbortSignal.abort(new Error("cancel staging"));
  await assert.rejects(runLinuxImage({ kernel: "missing", signal }), error => error === signal.reason);
});

test("KVM boots the matching CPU with a read-only raw disk and virtio console", () => {
  for (const [arch, machine] of [["x64", "q35"], ["arm64", "virt,gic-version=host"]]) {
    const path = "/tmp/image,ro=off";
    const args = qemuArguments(arch, { kernel: "/k", disks: [{ host: path, serial: "root", readOnly: true }], initrd: "/rd",
      append: "console=hvc0", cpus: 3, memoryMiB: 1024 });
    const arg = flag => args[args.indexOf(flag) + 1];
    assert.equal(arg("-accel"), "kvm");
    assert.equal(arg("-machine"), machine);
    assert.equal(arg("-cpu"), "host");
    assert.equal(arg("-smp"), "3");
    assert.equal(arg("-m"), "1024");
    assert.equal(arg("-initrd"), "/rd");
    assert.equal(arg("-nic"), "none");
    const image = JSON.parse(arg("-blockdev"));
    assert.deepEqual(image, { driver: "raw", "node-name": "disk0", "read-only": true,
      file: { driver: "file", filename: path, "read-only": true } });
    assert.ok(args.includes("virtio-blk-pci,drive=disk0,serial=root"));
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
