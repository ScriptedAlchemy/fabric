import "./private-home.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { kvmUnavailable, qemuArguments, runLinuxImage, serialGuest } from "@fabric/guest/linux-image";
import { runLinuxImage as webImage } from "@fabric/guest/web";

test("native images reject unknown options before any host or image lookup", async () => {
  await assert.rejects(runLinuxImage({ kernel: "missing", unknown: 1 }), /unsupported options: unknown/);
  await assert.rejects(webImage({ kernel: "./Image" }), { capability: "native-linux-image" });
  await assert.rejects(runLinuxImage({ kernel: "Image", memoryMiB: 0 }), /positive integers/);
  const signal = AbortSignal.abort(new Error("cancel staging"));
  await assert.rejects(runLinuxImage({ kernel: "missing", signal }), error => error === signal.reason);
});

test("images given as bytes are copied to disk beside the native cache and removed on failure, and a caller's file is used as it is", {
  skip: process.platform === "linux" && !await kvmUnavailable() ? false : "needs KVM",
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), "fabric-linux-image-"));
  const memory = await mkdtemp("/dev/shm/fabric-linux-image-");
  const previous = process.env.XDG_CACHE_HOME;
  t.after(async () => {
    if (previous === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = previous;
    await Promise.all([directory, memory].map(path => rm(path, { recursive: true, force: true })));
  });
  const kernel = join(directory, "Image"), missing = join(directory, "missing");
  await writeFile(kernel, "caller's kernel");
  const images = cache => join(cache, "unkernel-fabric", "images");

  process.env.XDG_CACHE_HOME = join(directory, "cache");
  await assert.rejects(runLinuxImage({ kernel, initrd: missing }), { code: "ENOENT" });
  await assert.rejects(access(images(process.env.XDG_CACHE_HOME)), { code: "ENOENT" }, "a VM booted from its caller's files stages nothing");

  await assert.rejects(runLinuxImage({ kernel: new TextEncoder().encode("kernel bytes"), initrd: missing }), { code: "ENOENT" });
  assert.deepEqual(await readdir(images(process.env.XDG_CACHE_HOME)), [], "the copy made for a VM that never started is removed");

  let requests = 0;
  const server = createServer((_request, response) => { requests++; response.end("downloaded kernel"); });
  server.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  await once(server, "listening");
  const download = new URL("http://127.0.0.1:" + server.address().port + "/Image");
  await assert.rejects(runLinuxImage({ kernel: download, initrd: missing }), { code: "ENOENT" });
  assert.equal(requests, 1);
  assert.deepEqual(await readdir(images(process.env.XDG_CACHE_HOME)), []);

  process.env.XDG_CACHE_HOME = memory;
  await assert.rejects(runLinuxImage({ kernel: new TextEncoder().encode("kernel bytes") }),
    { name: "DiskBackingError", message: /Kernel and root images are kept on disk, and .* is on tmpfs/ });
  await assert.rejects(runLinuxImage({ kernel: download }), { name: "DiskBackingError" });
  assert.equal(requests, 1);
  assert.deepEqual(await readdir(images(memory)), [], "no image byte was written to memory");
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

// A kill the host refuses arrives as a child error event, and the SIGKILL escalation can produce a second one.
// This fixture starts no process and sends no signal: it drives serialGuest with a stand-in that refuses.
test("a serial VM the host refuses to kill still runs its caller's cleanup", async () => {
  const { EventEmitter } = await import("node:events");
  const { PassThrough } = await import("node:stream");
  const refusals = [];
  const child = Object.assign(new EventEmitter(), {
    exitCode: null, signalCode: null, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    kill(signal) {
      refusals.push(signal);
      child.emit("error", Object.assign(new Error("kill EPERM"), { code: "EPERM" }));
      return false;
    },
  });
  const uncaught = [];
  const record = error => uncaught.push(error);
  process.on("uncaughtException", record);
  try {
    let cleaned = 0;
    const vm = serialGuest(child, { backend: "test", stopTimeoutMs: 1, async cleanup() { cleaned++; } });
    await assert.rejects(vm.stop(), /kill EPERM|could not be stopped/);
    assert.equal(cleaned, 1, "the caller's cleanup ran even though the VM could not be killed");
    assert.deepEqual(refusals, ["SIGTERM"], "the stop asked once before the escalation was cancelled");
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(uncaught.map(error => error.message), [], "no refusal reached the process");
  } finally {
    process.off("uncaughtException", record);
  }
});
