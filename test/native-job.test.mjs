import "./private-home.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { existsSync, readdirSync, readFileSync, readlinkSync, statfsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, open, readFile, readdir, rename, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable, duplexPair } from "node:stream";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { FabricUnavailableError } from "@fabric/guest/errors";
import { nodeFs } from "@fabric/guest/filesystem";
import { kvmUnavailable } from "@fabric/guest/linux-image";
import { checkNativeImage, directNetworkMountConflict, driveNativeJob, frame, frames, jobPayload, nativeJobProtocol, probeNativeJob,
  probeQemuNetworkSupport, qemuJobArguments, qemuProbeArguments, runNativeJob, validateDirectNetworkMounts, validateDisks, vzJobArguments,
  validateMounts, vzProbeCapabilities } from "@fabric/guest/native-job";
import { openWorkDisks, releaseWorkDisk, WorkDiskUnsupported } from "@fabric/guest/work-disk";
import { readCurrentNativeImage } from "./native-image-check.mjs";

const nativeImage = readCurrentNativeImage();

const probe = await probeNativeJob();
const vm = (name, run) => test(name, { skip: probe.available ? false : probe.reason }, run);
const digest = data => createHash("sha256").update(data).digest("hex");

async function fakeNativeImage(t, architecture) {
  const directory = await mkdtemp(join(tmpdir(), "native-job-image-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const kernel = architecture === "arm64" ? "Image" : "bzImage";
  const files = {};
  for (const name of [kernel, "initramfs.cpio.gz"]) {
    await writeFile(join(directory, name), name);
    files[name] = { sha256: digest(name), bytes: name.length };
  }
  await writeFile(join(directory, "manifest.json"), JSON.stringify({
    format: 1, architecture, pageSize: 4096, agentProtocol: nativeJobProtocol, kernel, initramfs: "initramfs.cpio.gz", files }));
  return { directory, architecture, kernel };
}

async function commandScript(path, body) {
  await writeFile(path, `#!/bin/sh\n${body}`, { mode: 0o700 });
}

function runNodeChild(script, env = {}) {
  const stdout = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8", cwd: fileURLToPath(new URL("../", import.meta.url)), env: { ...process.env, ...env },
  });
  return JSON.parse(stdout.trim());
}

function helperPid(helper) {
  if (process.platform === "linux") {
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      let stat, command;
      try {
        stat = readFileSync(`/proc/${entry}/stat`, "utf8");
        command = readFileSync(`/proc/${entry}/comm`, "utf8").trim();
      } catch { continue; }
      const parent = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      if (parent === process.pid && command.includes(helper)) return Number(entry);
    }
    return undefined;
  }
  const children = execFileSync("ps", ["-axo", "pid=,ppid=,comm="], { encoding: "utf8" });
  for (const line of children.split("\n")) {
    const [child, parent, command] = line.trim().split(/\s+/, 3);
    if (Number(parent) === process.pid && command?.includes(helper)) return Number(child);
  }
  return undefined;
}

function qemuPidForMemory(memoryMiB) {
  const marker = new RegExp(`(?:^|\\s)-m ${memoryMiB}(?:\\s|$)`);
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    let stat;
    try { stat = readFileSync(`/proc/${entry}/stat`, "utf8"); } catch { continue; }
    const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (Number(rest[1]) !== process.pid) continue;
    let command;
    try { command = readFileSync(`/proc/${entry}/cmdline`).toString().replaceAll("\0", " "); } catch { continue; }
    if (command.includes("qemu-system") && marker.test(command)) return Number(entry);
  }
  return undefined;
}

function vmRssKiB(pid) {
  const status = readFileSync(`/proc/${pid}/status`, "utf8");
  const rss = /^VmRSS:\s+(\d+)\s+kB$/m.exec(status);
  if (!rss) throw new Error(`no VmRSS for ${pid}`);
  return Number(rss[1]);
}

/** A stand-in for the VM process. The test plays the agent: it writes frames to `agent` and reads the host's from `next`. */
function simulatedVm(exportCount = 0) {
  const [control, agent] = duplexPair();
  const exports = Array.from({ length: exportCount }, () => duplexPair());
  const child = Object.assign(new EventEmitter(), {
    pid: undefined, exitCode: null, signalCode: null, stdout: new PassThrough(), stderr: new PassThrough(),
    stdio: [null, null, null, control, ...exports.map(([host]) => host)],
    kill() {
      if (child.signalCode) return false;
      child.signalCode = "SIGKILL";
      for (const stream of [control, agent, ...exports.flat()]) stream.destroy();
      child.stdout.end();
      child.stderr.end();
      setImmediate(() => child.emit("close"));
      return true;
    },
  });
  const read = frames(agent)[Symbol.asyncIterator]();
  return {
    child, agent, exports: exports.map(([, guest]) => guest),
    send: (...sent) => agent.write(Buffer.concat(sent.map(([kind, data]) =>
      frame(kind, Buffer.isBuffer(data) ? data : Buffer.from(data === undefined ? "" : JSON.stringify(data)))))),
    async next() {
      const { value, done } = await read.next();
      return done ? undefined : value;
    },
  };
}

function inputAck(sequence, accepted = true) {
  const frame = Buffer.alloc(5);
  frame.writeUInt32BE(sequence);
  frame[4] = Number(accepted);
  return frame;
}

const hello = { protocol: 12, kernel: "7.3.10", arch: "arm64" };
const startedGuest = { pid: 2, observed: { online: "0", present: "0", memTotalKiB: 1 << 20 } };
const exited = { wallMs: 1, userMs: 0, systemMs: 0, exitCode: 0 };

// The simulated kill schedules close on setImmediate; allow that close and its promise continuations to run.
const afterVmCloseTurn = () => new Promise(resolve => setImmediate(() => setImmediate(resolve)));

function simulate(vm, options = {}, exportMounts = []) {
  return driveNativeJob(vm.child, { command: "cat", args: [], payload: jobPayload("cat", [], options), hypervisor: "kvm",
    imageDigest: "0".repeat(64), start: performance.now(),
    exports: exportMounts.map(({ fs, guest }) => ({ fs, path: guest, readOnly: false })) }, { ...options, exportMounts });
}

test("a simulated agent runs a job through the host's control stream", async () => {
  const vm = simulatedVm();
  const ran = simulate(vm);
  vm.send(["H", hello]);
  assert.equal((await vm.next())?.[0], "J");
  vm.send(["S", startedGuest], ["1", Buffer.from("out")], ["X", exited]);
  const result = await ran;
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout.toString(), "out");
});

test("legacy agents and image manifests are refused before a job is dispatched", async t => {
  const directory = await mkdtemp(join(tmpdir(), "native-image-protocol-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const architecture = process.arch === "x64" ? "amd64" : process.arch;
  const kernel = architecture === "arm64" ? "Image" : "bzImage";
  const files = {};
  for (const name of [kernel, "initramfs.cpio.gz"]) {
    await writeFile(join(directory, name), name);
    files[name] = { sha256: digest(name), bytes: name.length };
  }
  const manifest = agentProtocol => writeFile(join(directory, "manifest.json"), JSON.stringify({
    format: 1, architecture, pageSize: 4096, agentProtocol, kernel, initramfs: "initramfs.cpio.gz", files }));
  for (const [label, protocol] of [["published", 8], ["disk-only", 9], ["mapping-only", 9], ["isolated-only", 10], ["unlimited-disk", 11]]) {
    await t.test(label, async () => {
      const vm = simulatedVm();
      const ran = simulate(vm);
      vm.send(["H", { ...hello, protocol }], ["S", startedGuest], ["X", exited]);
      await assert.rejects(ran, /Unsupported native job protocol/);
      const sent = [];
      for (let next; (next = await vm.next().catch(() => undefined));) sent.push(next[0]);
      assert.deepEqual(sent, []);
      await manifest(protocol);
      await assert.rejects(checkNativeImage(directory), new RegExp(`agent speaks protocol ${protocol} and this host speaks 12`));
    });
  }
  await manifest(12);
  assert.equal((await checkNativeImage(directory)).kernel, kernel);
  // A kernel from another build, beside an intact initramfs and manifest.
  await writeFile(join(directory, kernel), "K".repeat(kernel.length));
  await assert.rejects(checkNativeImage(directory), new RegExp(`${kernel} does not match its manifest; a native image's kernel and initramfs must come from one build`));
});

// The host's one frame reader used to wait for each output callback, so an acknowledgement already in the pipe
// never reached a callback that was waiting for it, and the job timed out.
test("an output callback can wait for its own stdin write", async () => {
  const vm = simulatedVm();
  let writer;
  const ran = simulate(vm, {
    onStdin: value => { writer = value; },
    async onStdout() { await writer.write(Buffer.from("ok\n")); },
  });
  vm.send(["H", hello]);
  assert.equal((await vm.next())?.[0], "J");
  vm.send(["S", startedGuest], ["1", Buffer.from("ready\n")]);
  assert.deepEqual(await vm.next(), ["I", Buffer.concat([Buffer.of(0, 0, 0, 1), Buffer.from("ok\n")])]);
  vm.send(["A", inputAck(1)]);
  assert.deepEqual(await vm.next(), ["O", Buffer.from("1")]);
  vm.send(["X", exited]);
  assert.equal((await ran).exitCode, 0);
});

test("native start diagnostics finish delivery before status 126 or 127 settles", async () => {
  for (const exitCode of [126, 127]) {
    const vm = simulatedVm(), entered = Promise.withResolvers(), observer = Promise.withResolvers();
    let settled = false;
    const ran = simulate(vm, { onStderr() { entered.resolve(); return observer.promise; } });
    void ran.then(() => { settled = true; }, () => { settled = true; });
    vm.send(["H", hello]);
    assert.equal((await vm.next())?.[0], "J");
    // The agent's notStarted path reports immediately after its diagnostic, without waiting for O.
    vm.send(["S", startedGuest], ["2", Buffer.from("cannot start command\n")], ["X", { ...exited, exitCode }]);
    await entered.promise;
    await afterVmCloseTurn();
    try { assert.equal(settled, false, "the result must wait for its diagnostic observer"); }
    finally { observer.resolve(); }
    const result = await ran;
    assert.equal(result.exitCode, exitCode);
    assert.equal(result.stderr.toString(), "cannot start command\n");
  }
});

test("a diagnostic observer failure after the native result frame fails the job", async () => {
  const vm = simulatedVm(), entered = Promise.withResolvers(), observer = Promise.withResolvers();
  const failure = new Error("cannot deliver diagnostic");
  const ran = simulate(vm, { onStderr() { entered.resolve(); return observer.promise; } });
  vm.send(["H", hello]);
  assert.equal((await vm.next())?.[0], "J");
  vm.send(["S", startedGuest], ["2", Buffer.from("missing command\n")], ["X", { ...exited, exitCode: 127 }]);
  await entered.promise;
  await afterVmCloseTurn();
  observer.reject(failure);
  await assert.rejects(ran, error => error === failure);
  assert.equal(vm.child.signalCode, "SIGKILL");
});

test("cancellation releases a diagnostic observer held past the native result frame", async () => {
  const vm = simulatedVm(), entered = Promise.withResolvers(), observer = Promise.withResolvers();
  const controller = new AbortController(), reason = new Error("cancel delivery");
  const ran = simulate(vm, { signal: controller.signal, onStderr() { entered.resolve(); return observer.promise; } });
  vm.send(["H", hello]);
  assert.equal((await vm.next())?.[0], "J");
  vm.send(["S", startedGuest], ["2", Buffer.from("missing command\n")], ["X", { ...exited, exitCode: 127 }]);
  await entered.promise;
  await afterVmCloseTurn();
  controller.abort(reason);
  await assert.rejects(ran, error => error === reason);
  observer.reject(new Error("observer rejected after cancellation"));
  await new Promise(resolve => setImmediate(resolve));
});

test("the native deadline still cancels diagnostic delivery after the result frame", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const vm = simulatedVm(), entered = Promise.withResolvers(), observer = Promise.withResolvers();
  const timeoutMs = 100;
  const ran = simulate(vm, { timeoutMs, onStderr() { entered.resolve(); return observer.promise; } });
  vm.send(["H", hello]);
  assert.equal((await vm.next())?.[0], "J");
  vm.send(["S", startedGuest], ["2", Buffer.from("missing command\n")], ["X", { ...exited, exitCode: 127 }]);
  await entered.promise;
  await afterVmCloseTurn();
  t.mock.timers.tick(timeoutMs);
  await assert.rejects(ran, { name: "TimeoutError" });
  observer.resolve();
});

test("a native result closes pending stdin before waiting for a diagnostic observer", async () => {
  const vm = simulatedVm();
  let writer, refused = false;
  const ran = simulate(vm, {
    onStdin(value) { writer = value; },
    async onStderr() {
      await assert.rejects(writer.write(Buffer.from("input")), { name: "JobStdinClosed" });
      refused = true;
    },
  });
  vm.send(["H", hello]);
  assert.equal((await vm.next())?.[0], "J");
  vm.send(["S", startedGuest], ["2", Buffer.from("missing command\n")], ["X", { ...exited, exitCode: 127 }]);
  assert.equal((await ran).exitCode, 127);
  assert.equal(refused, true);
});

test("the native host pipelines ordered stdin up to a byte window and keeps output acknowledgements live", async () => {
  const vm = simulatedVm();
  const ready = Promise.withResolvers();
  const stdout = Promise.withResolvers();
  const ran = simulate(vm, { onStdin: ready.resolve, onStdout: stdout.resolve });
  vm.send(["H", hello]);
  assert.equal((await vm.next())?.[0], "J");
  vm.send(["S", startedGuest]);
  const writer = await ready.promise;
  const chunk = 32 * 1024;
  const writing = writer.write(Buffer.alloc(1024 * 1024, 1));
  await assert.rejects(writer.write(Buffer.of(2)), { name: "JobStdinWindowFull" });
  const ending = writer.end();
  for (let sequence = 1; sequence <= 32; sequence++) {
    const [kind, payload] = await vm.next();
    assert.equal(kind, "I");
    assert.equal(payload.readUInt32BE(), sequence);
    assert.equal(payload.length - 4, chunk);
    assert.equal(payload[4], 1);
  }
  vm.send(["1", Buffer.from("ready")]);
  assert.deepEqual(await stdout.promise, Buffer.from("ready"));
  assert.deepEqual(await vm.next(), ["O", Buffer.from("1")]);
  vm.send(["A", inputAck(1)]);
  assert.deepEqual(await vm.next(), ["E", Buffer.of(0, 0, 0, 33)]);
  for (let sequence = 2; sequence <= 33; sequence++) vm.send(["A", inputAck(sequence)]);
  await Promise.all([writing, ending]);
  vm.send(["X", exited]);
  assert.equal((await ran).exitCode, 0);
});

test("one-shot native input stops when the command closes stdin with packets in flight", async () => {
  const vm = simulatedVm();
  const ran = simulate(vm, { input: Buffer.alloc(80 * 1024, 1) });
  vm.send(["H", hello]);
  assert.equal((await vm.next())?.[0], "J");
  vm.send(["S", startedGuest]);
  for (const [sequence, size] of [[1, 32768], [2, 32768], [3, 16384]]) {
    const [kind, payload] = await vm.next();
    assert.equal(kind, "I");
    assert.equal(payload.readUInt32BE(), sequence);
    assert.equal(payload.length - 4, size);
  }
  vm.send(["A", inputAck(1)], ["A", inputAck(2, false)], ["A", inputAck(3, false)], ["X", exited]);
  assert.equal((await ran).exitCode, 0);
});

test("a native stdin acknowledgement cannot skip an outstanding sequence", async () => {
  const vm = simulatedVm();
  const ran = simulate(vm, { input: Buffer.alloc(80 * 1024) });
  vm.send(["H", hello]);
  assert.equal((await vm.next())?.[0], "J");
  vm.send(["S", startedGuest]);
  assert.equal((await vm.next())?.[0], "I");
  vm.send(["A", inputAck(2)]);
  await assert.rejects(ran, /Invalid native stdin acknowledgement/);
});

// The host's contract: no output callback runs after the caller aborts, even for output it had already read.
test("output that arrives with the start frame is not delivered after the caller aborts from the start event", async () => {
  const vm = simulatedVm();
  const controller = new AbortController();
  const delivered = [];
  const ran = simulate(vm, {
    signal: controller.signal,
    onEvent: ({ type }) => { if (type === "started") controller.abort(); },
    onStdout: data => { delivered.push(data); },
  });
  vm.send(["H", hello]);
  assert.equal((await vm.next())?.[0], "J");
  vm.send(["S", startedGuest], ["1", Buffer.from("late")]);
  await assert.rejects(ran, { name: "AbortError" });
  assert.deepEqual(delivered, []);
});

// A job used to resolve while an export's backend was still closing, and a failed close went only to a log.
test("a native job settles after its exports' backends close, and a failed close fails the job", async () => {
  for (const failure of [undefined, new Error("the export could not close")]) {
    const vm = simulatedVm(1);
    const asked = Promise.withResolvers();
    const closing = Promise.withResolvers();
    const fs = { getattr: () => ({ type: "dir" }), readdir: () => [], open: () => assert.fail("nothing opens a file"),
      close() { asked.resolve(); return closing.promise; } };
    let settled = false;
    const ran = simulate(vm, {}, [{ fs, guest: "/work" }]);
    void ran.then(() => { settled = true; }, () => { settled = true; });
    vm.send(["H", hello]);
    assert.equal((await vm.next())?.[0], "J");
    vm.send(["S", startedGuest], ["X", exited]);
    await asked.promise;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false);
    if (failure) {
      closing.reject(failure);
      await assert.rejects(ran, { message: failure.message });
    } else {
      closing.resolve();
      assert.equal((await ran).exitCode, 0);
    }
  }
});

test("native frames survive fragmentation and reject invalid lengths", async () => {
  const packet = Buffer.concat([frame("1", Buffer.from([0, 255])), frame("E")]);
  assert.deepEqual(await Array.fromAsync(frames(Readable.from([...packet].map(byte => Buffer.of(byte))))),
    [["1", Buffer.of(0, 255)], ["E", Buffer.alloc(0)]]);
  await assert.rejects(Array.fromAsync(frames(Readable.from([Buffer.of(49, 0, 255, 255, 255)]))), /length/);
  await assert.rejects(Array.fromAsync(frames(Readable.from([packet.subarray(0, -1)]))), /Incomplete/);
});

vm("native output holds at most one 32 KiB frame while its reader pauses", async t => {
  const reading = Promise.withResolvers();
  const blocked = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const size = 64 * 1024 * 1024;
  let consoleTail = "", pending = 0, peak = 0, received = 0;
  const ended = runNativeJob("sh", ["-c", `
    dd if=/dev/zero bs=65536 count=1024 2>/dev/null &
    writer=$!
    while kill -0 "$writer" 2>/dev/null; do
      state=$(cat "/proc/$writer/wchan") || break
      if [ "$state" = anon_pipe_write ]; then
        printf 'fabric-test stdout blocked\\n' >/dev/console
        break
      fi
    done
    wait "$writer"
  `], {
    maxOutputBytes: 0,
    onConsole(data) {
      consoleTail = (consoleTail + data.toString()).slice(-8192);
      if (consoleTail.includes("fabric-test stdout blocked")) blocked.resolve();
    },
    async onStdout(data) {
      pending += data.length;
      peak = Math.max(peak, pending);
      reading.resolve();
      await resume.promise;
      await new Promise(resolve => setImmediate(resolve));
      pending -= data.length;
      received += data.length;
    },
  });
  try {
    await Promise.race([Promise.all([reading.promise, blocked.promise]), ended.then(() => assert.fail("The writer exited before it blocked"))]);
    assert.equal(received, 0);
    assert.ok(pending > 0 && pending <= 32 * 1024, `${pending} pending bytes`);
  } finally {
    resume.resolve();
  }
  assert.equal((await ended).exitCode, 0);
  assert.equal(received, size);
  assert.ok(peak > 0 && peak <= 32 * 1024, `${peak} peak pending bytes`);
  t.diagnostic(`${received} output bytes, ${peak} peak callback bytes`);
});

// The agent's source declares its protocol. The image build copies it from there, which test/native-vm-image.test.mjs checks; the host states what it expects.
test("the host expects the protocol the agent source declares", async () => {
  const source = await readFile(new URL("../native/vm-image/agent/main.go", import.meta.url), "utf8");
  assert.equal(Number(/^\s*protocol\s*=\s*(\d+)$/m.exec(source)?.[1]), nativeJobProtocol);
});

test("the native payload keeps workspace selections separate from the guest argv and environment", () => {
  const workspaceChanges = ["src", "dist/a b"];
  const workspaceEdits = [{ path: "src/a", base64: "YQ==" }];
  const options = { cwd: "/workspace", workspaceChanges, workspaceEdits, root: { image: "root.img" } };
  const payload = JSON.parse(jobPayload("make", ["test"], options));
  assert.deepEqual(payload.workspaceChanges, workspaceChanges);
  assert.deepEqual(payload.workspaceEdits, workspaceEdits);
  assert.deepEqual(payload.argv.map(item => Buffer.from(item, "base64").toString()), ["make", "test"]);
  assert.ok(!Object.hasOwn(JSON.parse(jobPayload("make", [])), "workspaceChanges"));
});

test("native validation considers guest paths and preserves raw argv", async () => {
  const payload = JSON.parse(jobPayload("printf", [Buffer.of(255)]));
  assert.equal(payload.argv[1], "/w==");
  assert.throws(() => jobPayload("printf", ["a\0b"]), /NUL/);
  for (const guest of ["relative", "/one/../two", "/one/./two"]) {
    await assert.rejects(validateMounts([{ host: ".", guest }]), /Invalid/);
  }
  await assert.rejects(validateMounts([{ host: ".", guest: "/one" }, { host: ".", guest: "/one" }]), /duplicated/);
});

test("QEMU uses an independent control port, KVM and explicit read-only shares", () => {
  const args = qemuJobArguments("arm64", { kernel: "Image", initrd: "initrd", append: "console=hvc0", cpus: 1, memoryMiB: 768 },
    [{ host: "/one,two", tag: "fabric0", readOnly: true }]);
  assert.ok(args.includes("kvm"));
  assert.ok(args.includes("virtserialport,chardev=control,name=fabric.control"));
  assert.ok(args.includes("virtio-balloon-pci,free-page-reporting=on"));
  assert.ok(args.includes("local,id=fabric0,path=/one,,two,security_model=none,readonly=on"));
  const x86 = qemuJobArguments("x86_64", { kernel: "bzImage", initrd: "initrd", append: "console=hvc0", cpus: 1, memoryMiB: 768 });
  assert.ok(x86.includes("virtio-balloon-pci,free-page-reporting=on"));
});

test("only direct jobs request networking, with DHCP confined to QEMU", () => {
  const image = { kernel: "Image", initrd: "initrd", append: "console=hvc0", cpus: 1, memoryMiB: 768 };
  const option = (args, name) => args[args.indexOf(name) + 1];
  const qemu = qemuJobArguments("arm64", image), vz = vzJobArguments(image);
  assert.equal(option(qemu, "-nic"), "none");
  assert.equal(option(qemu, "-append"), "console=hvc0");
  assert.ok(!vz.includes("--network"));
  assert.equal(option(vz, "--append"), "console=hvc0");
  const direct = { ...image, network: "direct" };
  const qemuDirect = qemuJobArguments("arm64", direct), vzDirect = vzJobArguments(direct);
  assert.deepEqual(qemuDirect.filter(arg => arg === "-nic"), ["-nic"]);
  assert.equal(option(qemuDirect, "-nic"), "user,id=net,model=virtio-net-pci");
  assert.equal(option(qemuDirect, "-global"), "virtio-net-pci.romfile=");
  assert.ok(!qemu.includes("-global"));
  assert.ok(!qemuDirect.some(arg => arg.includes("hostfwd")));
  assert.equal(option(qemuDirect, "-append"), "console=hvc0 ip=dhcp");
  assert.equal(option(vzDirect, "--network"), "direct");
  assert.equal(option(vzDirect, "--append"), "console=hvc0");
  const field = options => JSON.parse(jobPayload("sh", [], options).toString()).network;
  assert.equal(field({}), undefined);
  assert.equal(field({ network: "isolated" }), undefined);
  assert.equal(field({ network: "direct" }), "direct");
  assert.throws(() => jobPayload("sh", [], { network: "bridged" }), /network must be "isolated" or "direct"/);
});

test("direct networking refuses mounts covering /etc/resolv.conf and reports the conflict for admission", () => {
  for (const guest of ["/etc/resolv.conf", "/etc", "/"]) {
    assert.equal(directNetworkMountConflict(["/work", guest]), guest);
    assert.equal(directNetworkMountConflict([{ guest: "/work" }, { guest }]), guest);
    assert.equal(directNetworkMountConflict(["/work", { at: guest }]), guest);
    assert.throws(() => validateDirectNetworkMounts("direct", [guest]), error =>
      error instanceof TypeError && error.message === `Direct networking cannot mount ${guest}: it would cover /etc/resolv.conf`);
  }
  for (const guest of ["/work", "/etc/hosts", "/etc/resolv.conf.d", "/etc/resolv.conf.d/nameserver", "/etc/resolv.conf.local"]) {
    assert.equal(directNetworkMountConflict([guest]), undefined);
  }
  assert.equal(directNetworkMountConflict([]), undefined);
  assert.doesNotThrow(() => validateDirectNetworkMounts(undefined, ["/", "/etc", "/etc/resolv.conf"]));
  assert.doesNotThrow(() => validateDirectNetworkMounts("isolated", ["/", "/etc", "/etc/resolv.conf"]));
});

test("a direct job with a resolver-covering mount fails before probing or allocating a work disk", async t => {
  const directory = await mkdtemp(join(tmpdir(), "native-job-mounts-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const host = join(directory, "host"), workDir = join(directory, "disks");
  await mkdir(host);
  const options = { workDiskDir: workDir, workDiskMiB: 16, network: "direct", imageDir: join(directory, "missing-image"),
    onEvent() { assert.fail("the rejected job emitted a VM event"); } };
  for (const guest of ["/etc/resolv.conf", "/etc", "/"]) {
    const message = `Direct networking cannot mount ${guest}: it would cover /etc/resolv.conf`;
    await assert.rejects(runNativeJob("true", [], { ...options, mounts: [{ host, guest, readOnly: true }] }),
      error => error instanceof TypeError && error.message === message);
    await assert.rejects(runNativeJob("true", [], { ...options, exportMounts: [{ fs: {}, guest }] }),
      error => error instanceof TypeError && error.message === message);
  }
  await assert.rejects(stat(workDir), { code: "ENOENT" });
});

test("QEMU probe arguments distinguish isolated and direct support and probe user networking without booting", async t => {
  const option = (args, name) => args[args.indexOf(name) + 1];
  for (const arch of ["arm64", "x64"]) {
    const isolated = qemuProbeArguments(arch, false), direct = qemuProbeArguments(arch, true);
    assert.equal(option(isolated, "-nic"), "none");
    assert.equal(option(direct, "-nic"), "user,id=net,model=virtio-net-pci");
    assert.equal(option(direct, "-global"), "virtio-net-pci.romfile=");
    assert.ok(!isolated.includes("-global"));
    assert.equal(option(isolated, "-machine"), arch === "arm64" ? "virt,gic-version=host" : "q35");
    assert.equal(option(isolated, "-qmp"), "stdio");
    assert.ok(isolated.includes("-S") && !isolated.includes("user,id=net,model=virtio-net-pci"));
  }
  const directory = await mkdtemp(join(tmpdir(), "native-job-qemu-probe-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const log = join(directory, "log");
  const make = async (name, mode) => {
    const path = join(directory, name);
    const body = mode === "base-fail"
      ? 'echo "qemu: kvm acceleration is unavailable" >&2; exit 1\n'
      : `for arg in "$@"; do printf '%s\\n' "$arg"; done >> ${JSON.stringify(log)}
printf -- '---\\n' >> ${JSON.stringify(log)}
case " $* " in
  *" -nic user,id=net,model=virtio-net-pci "*)
    ${mode === "no-user" ? 'echo "qemu: user networking is unavailable" >&2; exit 1' : ":"} ;;
esac
cat >/dev/null
exit 0
`;
    await commandScript(path, body);
    return path;
  };
  const ok = await make("qemu-ok", "ok"), noUser = await make("qemu-no-user", "no-user"), broken = await make("qemu-broken", "base-fail");
  assert.deepEqual(await probeQemuNetworkSupport(ok, "arm64"), { supported: true });
  const logged = async () => (await readFile(log, "utf8")).split("---\n").filter(Boolean)
    .map(block => block.trimEnd().split("\n"));
  let calls = await logged();
  assert.equal(calls.length, 1);
  assert.equal(option(calls[0], "-nic"), "user,id=net,model=virtio-net-pci");
  await writeFile(log, "");
  const absent = await probeQemuNetworkSupport(noUser, "arm64");
  assert.equal(absent.supported, false);
  assert.match(absent.reason, /cannot attach a limited user-mode NIC.*user networking is unavailable/s);
  calls = await logged();
  assert.equal(calls.length, 2);
  assert.equal(option(calls[0], "-nic"), "user,id=net,model=virtio-net-pci");
  assert.equal(option(calls[1], "-nic"), "none");
  await assert.rejects(probeQemuNetworkSupport(broken, "x64"), /kvm acceleration is unavailable/);
});

test("the VZ probe reports direct networking only when the helper announces it", () => {
  assert.deepEqual(vzProbeCapabilities({ nativeJobProtocol: 4, hostSockets: true }), { directNetwork: true });
  const old = vzProbeCapabilities({ nativeJobProtocol: 4 });
  assert.equal(old.directNetwork, false);
  assert.match(old.directNetworkReason, /direct networking/i);
  assert.throws(() => vzProbeCapabilities({ nativeJobProtocol: 3, hostSockets: true }), /Unsupported native job helper protocol/);
  assert.throws(() => vzProbeCapabilities({ nativeJobProtocol: 4, hostSockets: "yes" }), /Invalid native job helper probe/);
});

test("the Linux probe keeps isolated jobs available when QEMU lacks user networking and refuses direct jobs before a work disk", async t => {
  const directory = await mkdtemp(join(tmpdir(), "native-job-linux-probe-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const architecture = process.arch === "x64" ? "amd64" : process.arch;
  const image = await fakeNativeImage(t, architecture);
  const bin = join(directory, "bin"), mock = join(directory, "linux-image.mjs"), workDir = join(directory, "disks");
  await mkdir(bin);
  const qemu = architecture === "arm64" ? "qemu-system-aarch64" : "qemu-system-x86_64";
  await commandScript(join(bin, "setpriv"), 'if [ "$1" = "--version" ]; then echo "setpriv 2.39"; exit 0; fi\nexec "$@"\n');
  await commandScript(join(bin, qemu), `case " $* " in
  *" -nic user,id=net,model=virtio-net-pci "*)
    if [ "$FABRIC_TEST_QEMU" = "no-user" ]; then
      echo "qemu: user networking is unavailable" >&2
      exit 1
    fi ;;
esac
if [ "$FABRIC_TEST_QEMU" = "base-fail" ]; then
  echo "qemu: kvm acceleration is unavailable" >&2
  exit 1
fi
cat >/dev/null
exit 0
`);
  await writeFile(mock, `export const kvmUnavailable = async () => undefined;
export const parentBound = (_name, executable, args) => args;
export { qemuArguments, qemuNetworkArguments } from ${JSON.stringify(import.meta.resolve("@fabric/guest/linux-image"))};
`);
  const result = runNodeChild(`
    import { registerHooks } from "node:module";
    import { pathToFileURL } from "node:url";
    registerHooks({ resolve(specifier, context, next) {
      return specifier === "./linux-image.ts" && context.parentURL?.endsWith("/packages/guest/src/native-job.ts")
        ? { url: pathToFileURL(process.env.FABRIC_TEST_LINUX_IMAGE).href, shortCircuit: true } : next(specifier, context);
    } });
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    const { probeNativeJob, runNativeJob } = await import("@fabric/guest/native-job");
    const imageDir = process.env.FABRIC_TEST_IMAGE;
    process.env.FABRIC_TEST_QEMU = "ok";
    const ok = await probeNativeJob({ imageDir, checkoutHints: false });
    process.env.FABRIC_TEST_QEMU = "no-user";
    const absent = await probeNativeJob({ imageDir, checkoutHints: false });
    let directError;
    try {
      await runNativeJob("true", [], { imageDir, network: "direct", workDiskDir: process.env.FABRIC_TEST_WORK,
        workDiskMiB: 16, checkoutHints: false });
      directError = null;
    } catch (error) {
      directError = { name: error.name, capability: error.capability, message: error.message };
    }
    process.env.FABRIC_TEST_QEMU = "base-fail";
    const broken = await probeNativeJob({ imageDir, checkoutHints: false });
    console.log(JSON.stringify({ ok, absent, directError, broken }));
  `, { FABRIC_TEST_LINUX_IMAGE: mock, FABRIC_TEST_IMAGE: image.directory, FABRIC_TEST_WORK: workDir,
    PATH: `${bin}:${process.env.PATH}` });
  assert.equal(result.ok.available, true);
  assert.equal(result.ok.directNetwork, true);
  assert.equal(result.ok.directNetworkReason, undefined);
  assert.equal(result.absent.available, true);
  assert.equal(result.absent.directNetwork, false);
  assert.match(result.absent.directNetworkReason, /cannot attach a limited user-mode NIC.*user networking is unavailable/s);
  assert.equal(result.directError?.name, "FabricUnavailableError");
  assert.equal(result.directError?.capability, "native-vm");
  assert.match(result.directError?.message, /cannot attach a limited user-mode NIC.*user networking is unavailable/s);
  assert.equal(result.broken.available, false);
  assert.match(result.broken.reason, /kvm acceleration is unavailable/);
  assert.match(result.broken.reason, /Install QEMU and util-linux/);
  await assert.rejects(stat(workDir), { code: "ENOENT" });
});

test("what a direct QEMU guest sends passes Fabric's connection limit", { skip: process.platform !== "linux" && "needs Linux" }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "native-job-gate-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const architecture = process.arch === "x64" ? "amd64" : process.arch;
  const image = await fakeNativeImage(t, architecture);
  const bin = join(directory, "bin"), mock = join(directory, "linux-image.mjs"), counted = join(directory, "counted"), launcher = join(directory, "qemu.mjs");
  await mkdir(bin);
  await commandScript(join(bin, "setpriv"), 'if [ "$1" = "--version" ]; then echo "setpriv 2.39"; exit 0; fi\nexec "$@"\n');
  await commandScript(join(bin, architecture === "arm64" ? "qemu-system-aarch64" : "qemu-system-x86_64"),
    `case " $* " in *",id=gate-out,fd="*) exec "${process.execPath}" "${launcher}" "$@" ;; esac\ncat >/dev/null\n`);
  // Opens 150 connections to the internet and then sends one local packet. It counts those let through before that one.
  await writeFile(launcher, `import { writeFileSync } from "node:fs";
import { Socket } from "node:net";
const channel = id => new Socket({ fd: Number(process.argv.map(arg => new RegExp("id=" + id + ",fd=(\\\\d+)").exec(arg)?.[1]).find(Boolean)) });
const packet = (to, port) => {
  const bytes = Buffer.alloc(4 + 14 + 40);
  bytes.writeUInt32BE(54);
  bytes.writeUInt16BE(0x0800, 16);
  bytes.set([0x45], 18);
  bytes[27] = 6;
  bytes.set(to, 34);
  bytes.writeUInt16BE(port, 38);
  bytes[51] = 2;
  return bytes;
};
let received = Buffer.alloc(0);
channel("gate-in").on("data", data => {
  received = Buffer.concat([received, data]);
  // More connections may follow the local packet in the same read, once the limit lets them.
  const before = Array.from({ length: Math.floor(received.length / 58) }, (_, i) => received[i * 58 + 34]).indexOf(10);
  if (before < 0) return;
  writeFileSync(${JSON.stringify(counted)}, String(before));
  process.exit(1);
});
channel("gate-out").write(Buffer.concat([...Array.from({ length: 150 }, (_, i) => packet([203, 0, 113, 9], 1000 + i)), packet([10, 0, 2, 1], 1)]));
`);
  await writeFile(mock, `export const kvmUnavailable = async () => undefined;
export const parentBound = (_name, executable, args) => [executable, ...args];
export { qemuArguments, qemuNetworkArguments } from ${JSON.stringify(import.meta.resolve("@fabric/guest/linux-image"))};
`);
  runNodeChild(`
    import { registerHooks } from "node:module";
    import { pathToFileURL } from "node:url";
    registerHooks({ resolve(specifier, context, next) {
      return specifier === "./linux-image.ts" && context.parentURL?.endsWith("/packages/guest/src/native-job.ts")
        ? { url: pathToFileURL(process.env.FABRIC_TEST_LINUX_IMAGE).href, shortCircuit: true } : next(specifier, context);
    } });
    const { runNativeJob } = await import("@fabric/guest/native-job");
    const error = await runNativeJob("true", [], { imageDir: process.env.FABRIC_TEST_IMAGE, network: "direct",
      workDiskDir: process.env.FABRIC_TEST_WORK, workDiskMiB: 16, checkoutHints: false }).catch(error => error);
    console.log(JSON.stringify({ error: String(error) }));
  `, { FABRIC_TEST_LINUX_IMAGE: mock, FABRIC_TEST_IMAGE: image.directory, FABRIC_TEST_WORK: join(directory, "disks"),
    PATH: `${bin}:${process.env.PATH}` });
  const passed = Number(await readFile(counted, "utf8"));
  assert.ok(passed >= 100 && passed < 150, `${passed} of 150 connections passed at once`);
});

test("the VZ probe accepts old helpers for isolated jobs, supports direct jobs on new helpers, and refuses direct jobs before a work disk", async t => {
  const directory = await mkdtemp(join(tmpdir(), "native-job-vz-probe-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const image = await fakeNativeImage(t, "arm64");
  const bin = join(directory, "bin"), workDir = join(directory, "disks");
  await mkdir(bin);
  await commandScript(join(bin, "sw_vers"), 'if [ "$1" = "-productVersion" ]; then echo 13.0; fi\nexit 0\n');
  await commandScript(join(bin, "codesign"), "exit 0\n");
  const asset = async (name, probe) => {
    const root = join(directory, `assets-${name}`);
    const platform = join(root, "native", "darwin-arm64");
    await mkdir(platform, { recursive: true });
    const helper = join(platform, "unkernel-vz");
    await commandScript(helper, `if [ "$1" = "probe" ]; then printf '%s\\n' '${JSON.stringify(probe)}'; exit 0; fi
echo "unexpected boot" >&2
exit 2
`);
    const bytes = await readFile(helper);
    await writeFile(join(root, "native", "manifest.json"), JSON.stringify({
      "darwin-arm64": { "unkernel-vz": { file: "unkernel-vz", sha256: digest(bytes) } } }));
    return pathToFileURL(root.endsWith("/") ? root : root + "/").href;
  };
  const baseProbe = { supported: true, architecture: "arm64", nativeJobProtocol: 4, minCpus: 1, maxCpus: 8, minMemoryBytes: 1, maxMemoryBytes: 1 };
  const oldBase = await asset("old", { ...baseProbe, directNetwork: true });
  const newBase = await asset("new", { ...baseProbe, hostSockets: true });
  const invalidBase = await asset("invalid", { ...baseProbe, hostSockets: "yes" });
  const result = runNodeChild(`
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
    Object.defineProperty(process, "arch", { value: "arm64", configurable: true });
    const { probeNativeJob, runNativeJob } = await import("@fabric/guest/native-job");
    const imageDir = process.env.FABRIC_TEST_IMAGE;
    const old = await probeNativeJob({ imageDir, assetBase: process.env.FABRIC_TEST_OLD, checkoutHints: false });
    const fresh = await probeNativeJob({ imageDir, assetBase: process.env.FABRIC_TEST_NEW, checkoutHints: false });
    const invalid = await probeNativeJob({ imageDir, assetBase: process.env.FABRIC_TEST_INVALID, checkoutHints: false });
    let directError;
    try {
      await runNativeJob("true", [], { imageDir, assetBase: process.env.FABRIC_TEST_OLD, network: "direct",
        workDiskDir: process.env.FABRIC_TEST_WORK, workDiskMiB: 16, checkoutHints: false });
      directError = null;
    } catch (error) {
      directError = { name: error.name, capability: error.capability, message: error.message };
    }
    console.log(JSON.stringify({ old, fresh, invalid, directError }));
  `, { FABRIC_TEST_IMAGE: image.directory, FABRIC_TEST_OLD: oldBase, FABRIC_TEST_NEW: newBase,
    FABRIC_TEST_INVALID: invalidBase, FABRIC_TEST_WORK: workDir, PATH: `${bin}:${process.env.PATH}` });
  assert.equal(result.old.available, true);
  assert.equal(result.old.directNetwork, false);
  assert.match(result.old.directNetworkReason, /direct networking/i);
  assert.equal(result.fresh.available, true);
  assert.equal(result.fresh.directNetwork, true);
  assert.equal(result.fresh.directNetworkReason, undefined);
  assert.equal(result.invalid.available, false);
  assert.match(result.invalid.reason, /Invalid native job helper probe/);
  assert.equal(result.directError?.name, "FabricUnavailableError");
  assert.equal(result.directError?.capability, "native-vm");
  assert.match(result.directError?.message, /does not support direct networking/i);
  await assert.rejects(stat(workDir), { code: "ENOENT" });
});

test("the VZ helper attaches only its private socket pair for direct guests", async () => {
  const source = await readFile(new URL("../native/vz/unkernel-vz.swift", import.meta.url), "utf8");
  assert.match(source, /let hostSockets = true/);
  assert.match(source, /VZFileHandleNetworkDeviceAttachment/);
  assert.doesNotMatch(source, /VZNATNetworkDeviceAttachment|VZBridgedNetworkDeviceAttachment/);
});

test("QEMU attaches each job disk as a virtio-blk device with its serial", async () => {
  const image = { kernel: "Image", initrd: "initrd", append: "console=hvc0", cpus: 1, memoryMiB: 768 };
  assert.ok(!qemuJobArguments("arm64", image).includes("-blockdev"));
  const args = qemuJobArguments("arm64", { ...image, disks: [
    { host: "/data/root.img", serial: "fabric-root", readOnly: true }, { host: "/data/scratch,1.img", serial: "scratch", readOnly: false },
    { host: "/data/work.img", serial: "fabric-work", readOnly: false, reserved: true }] });
  const blockdevs = args.flatMap((arg, index) => args[index - 1] === "-blockdev" ? [JSON.parse(arg)] : []);
  assert.deepEqual(blockdevs, [
    { driver: "raw", "node-name": "disk0", "read-only": true, file: { driver: "file", filename: "/data/root.img", "read-only": true } },
    { driver: "raw", "node-name": "disk1", "read-only": false, file: { driver: "file", filename: "/data/scratch,1.img", "read-only": false } },
    // Only the disk that goes with its VM may ignore the guest's flushes.
    { driver: "raw", "node-name": "disk2", "read-only": false, cache: { "no-flush": true },
      file: { driver: "file", filename: "/data/work.img", "read-only": false, cache: { "no-flush": true } } },
  ]);
  assert.ok(args.includes("virtio-blk-pci,drive=disk2,serial=fabric-work,discard=off,write-zeroes=off,request-merging=off"));
  assert.ok(args.includes("virtio-blk-pci,drive=disk0,serial=fabric-root"));
  assert.ok(args.includes("virtio-blk-pci,drive=disk1,serial=scratch"));
  const directory = await mkdtemp(join(tmpdir(), "native-job-disks-"));
  try {
    await writeFile(join(directory, "disk"), "");
    const disk = { host: join(directory, "disk"), serial: "one", readOnly: true };
    await assert.rejects(validateDisks([disk, disk]), /duplicated disk serial one/);
    await assert.rejects(validateDisks([{ ...disk, serial: "a,readonly=off" }]), /Invalid/);
    await assert.rejects(validateDisks([{ ...disk, serial: "x".repeat(21) }]), /Invalid/);
    await assert.rejects(validateDisks([{ ...disk, host: directory }]), /not a regular file/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the KVM guest's page size matches its selected image manifest", {
  skip: probe.hypervisor === "kvm" ? false : `hypervisor is ${probe.hypervisor ?? "unavailable"}`,
}, async () => {
  const result = await runNativeJob("awk", ["/^KernelPageSize:/ {print $2 * 1024; exit}", "/proc/self/smaps"]);
  assert.equal(result.exitCode, 0, result.stderr.toString());
  assert.equal(result.imageDigest, probe.imageDigest);
  assert.equal(Number(result.stdout.toString().trim()), probe.pageSize);
});

test("concurrent native jobs share an in-progress probe and later jobs probe again", {
  skip: probe.hypervisor === "kvm" ? false : "needs KVM",
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), "fabric-job-probe-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const calls = join(directory, "probes");
  const setpriv = execFileSync("which", ["setpriv"], { encoding: "utf8" }).trim();
  const wrapper = join(directory, "setpriv");
  await writeFile(wrapper, '#!/bin/sh\nif [ "$1" = --version ]; then echo probe >> "$FABRIC_TEST_PROBES"; fi\nexec "$FABRIC_TEST_SETPRIV" "$@"\n',
    { mode: 0o700 });
  const path = process.env.PATH;
  process.env.PATH = `${directory}:${path}`;
  process.env.FABRIC_TEST_PROBES = calls;
  process.env.FABRIC_TEST_SETPRIV = setpriv;
  t.after(() => {
    process.env.PATH = path;
    delete process.env.FABRIC_TEST_PROBES;
    delete process.env.FABRIC_TEST_SETPRIV;
  });

  const concurrent = await Promise.all([runNativeJob("true"), runNativeJob("true")]);
  assert.deepEqual(concurrent.map(result => result.exitCode), [0, 0]);
  assert.equal(await readFile(calls, "utf8"), "probe\n");
  assert.equal((await runNativeJob("true")).exitCode, 0);
  assert.equal(await readFile(calls, "utf8"), "probe\nprobe\n");
});

test("a KVM guest returns memory it has freed to the host", {
  skip: probe.hypervisor === "kvm" ? false : `hypervisor is ${probe.hypervisor ?? "unavailable"}`,
  timeout: 180_000,
}, async () => {
  const gib = 1024 * 1024;
  let pid, oomScore;
  let text = "";
  let phase = "boot";
  let peak = 0;
  let floor = Infinity;
  let removedAt = 0;
  let timer;
  const script = [
    "set -eu",
    "mkdir /m",
    "mount -t tmpfs -o size=3g none /m",
    "dd if=/dev/zero of=/m/f bs=1M count=2048 2>/dev/null",
    "/bin/echo SIZE $(stat -c %s /m/f)",
    "sleep 2",
    "rm /m/f",
    "/bin/echo REMOVED",
    "sleep 25",
  ].join("\n");
  try {
    const result = await runNativeJob("sh", ["-c", script], {
      cpus: 1, memoryMiB: 4096, timeoutMs: 150_000,
      onEvent: ({ type }) => {
        if (type !== "started" || timer) return;
        timer = setInterval(() => {
          pid ??= qemuPidForMemory(4096);
          if (!pid) return;
          oomScore ??= readFileSync(`/proc/${pid}/oom_score_adj`, "utf8").trim();
          let rss;
          try { rss = vmRssKiB(pid); } catch { return; }
          if (phase === "filled") peak = Math.max(peak, rss);
          if (phase === "removed" && Date.now() - removedAt < 20_000) floor = Math.min(floor, rss);
        }, 200);
      },
      onStdout: chunk => {
        text += chunk.toString();
        if (phase === "boot" && text.includes("SIZE ")) phase = "filled";
        if (phase === "filled" && text.includes("REMOVED\n")) {
          phase = "removed";
          removedAt = Date.now();
        }
      },
    });
    assert.equal(result.exitCode, 0, result.stderr.toString());
    assert.match(text, /SIZE 2147483648\n/);
    assert.equal(phase, "removed");
    assert.ok(pid);
    assert.equal(oomScore, "1000", "the kernel ends a guest before the provider and the host's services");
    assert.ok(peak >= 1.5 * gib, `filled RSS ${peak} KiB never reached 1.5 GiB`);
    assert.ok(floor < Infinity, "no host RSS sample after the guest freed the file");
    assert.ok(peak - floor >= gib, `host RSS fell ${peak - floor} KiB after the free, want at least 1 GiB`);
  } finally {
    clearInterval(timer);
  }
});

test("a KVM guest returns the cache of a file it keeps to the host", {
  skip: !probe.available ? probe.reason : probe.hypervisor !== "kvm" && "needs KVM",
}, async () => {
  const stop = new AbortController();
  let readMemory, timer, held;
  try {
    // A slow host may see the first pages leave while the guest still writes, so this waits for no peak.
    await assert.rejects(runNativeJob("sh", ["-c", "dd if=/dev/zero of=/tmp/kept bs=1M count=1024 2>/dev/null; sync; echo WRITTEN; sleep 600"], {
      cpus: 1, memoryMiB: 2048, workDiskMiB: 1536, timeoutMs: 300_000, signal: stop.signal,
      onResidentMemory: read => { readMemory = read; },
      onStdout: chunk => {
        if (!chunk.toString().includes("WRITTEN")) return;
        timer = setInterval(() => {
          held = readMemory();
          if (held && held.residentMiB + held.swappedMiB < 1024) stop.abort(new Error("returned"));
        }, 200);
      },
    }), /returned/, `the host holds ${JSON.stringify(held)} for a guest that keeps a 1024 MiB file`);
  } finally {
    clearInterval(timer);
  }
});

test("a growing work disk follows what its guest keeps, and the guest waits while the host is short of space", {
  skip: probe.hypervisor === "kvm" ? false : `hypervisor is ${probe.hypervisor ?? "unavailable"}`,
  timeout: 180_000,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), "native-job-grows-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let short = false;
  const freeBytes = () => {
    const { bavail, bsize } = statfsSync(directory);
    return short ? 4096 : bavail * bsize;
  };
  const disk = await (await openWorkDisks(directory, { freeBytes })).allocate(8192, t.signal, { grows: true });
  await using file = await open(disk.path);
  const heldMiB = async () => (await file.stat()).blocks / 2048;
  const before = await heldMiB();
  const said = new Map(), stop = new AbortController();
  const heard = word => said.get(word)?.promise ?? said.set(word, Promise.withResolvers()).get(word).promise;
  let ticks = 0;
  const job = runNativeJob("sh", ["-c", "dd if=/dev/urandom of=/tmp/f bs=1M count=1024 2>/dev/null; sync; echo WRITTEN; while :; do sleep 1; echo tick; [ -e /tmp/f ] && [ $((n=n+1)) = 12 ] && rm /tmp/f && sync && echo DELETED; done"], {
    cpus: 1, memoryMiB: 1024, timeoutMs: 170_000, workDisk: disk, signal: stop.signal,
    onStdout: chunk => {
      ticks += chunk.toString().split("tick").length - 1;
      for (const word of ["WRITTEN", "DELETED"]) if (chunk.toString().includes(word)) { heard(word); said.get(word).resolve(); }
    },
  });
  const until = async holds => { while (!await holds()) await new Promise(resolve => setTimeout(resolve, 200)); };
  const steps = (async () => {
    await heard("WRITTEN");
    assert.ok(before < 256, `an empty disk holds ${before} MiB`);
    assert.ok(await heldMiB() >= 1024);
    short = true;
    // The guest ticks every second. Three quiet seconds mean that it is paused.
    let seen = -1;
    await until(async () => { if (seen === ticks) return true; seen = ticks; await new Promise(resolve => setTimeout(resolve, 3000)); return false; });
    short = false;
    await until(() => ticks > seen);
    await heard("DELETED");
    await until(async () => await heldMiB() < before + 256);
    stop.abort(new Error("shrunk"));
  })();
  await Promise.all([steps, assert.rejects(job, /shrunk/)]);
});

test("a pause for disk space does not count against the job's time limit", {
  skip: probe.hypervisor === "kvm" ? false : `hypervisor is ${probe.hypervisor ?? "unavailable"}`,
  timeout: 180_000,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), "native-job-pause-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let short = false;
  const disks = await openWorkDisks(directory, { freeBytes: () => short ? 4096 : 100 * 2 ** 30 });
  const events = [];
  const result = await runNativeJob("sh", ["-c", "echo READY; sleep 5; echo FINISHED"], {
    cpus: 1, memoryMiB: 512, timeoutMs: 15_000, workDisk: await disks.allocate(1024, t.signal, { grows: true }),
    onStdout: chunk => { if (chunk.toString().includes("READY")) short = true; },
    onEvent: ({ type }) => {
      events.push(type);
      if (type === "paused") setTimeout(() => { short = false; }, 16_000);
    },
  });
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout.toString(), /FINISHED/);
  assert.deepEqual(events.filter(type => type === "paused" || type === "resumed"), ["paused", "resumed"]);
});

test("a KVM probe tells a missing device from a missing permission", { skip: process.getuid?.() === 0 && "root opens any file" }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "native-job-kvm-"));
  try {
    const missing = await kvmUnavailable(join(directory, "kvm"));
    assert.match(missing, /no \/dev\/kvm/);
    assert.doesNotMatch(missing, /usermod/);
    const device = join(directory, "denied");
    await writeFile(device, "");
    await chmod(device, 0o600);
    assert.equal(await kvmUnavailable(device), undefined);
    await chmod(device, 0);
    const denied = await kvmUnavailable(device);
    assert.match(denied, /\/dev\/kvm exists but this user cannot open it/);
    assert.match(denied, /sudo usermod -aG kvm \$USER/);
    assert.match(denied, /log in again/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

vm("native VM probe explains how to build a missing image", async () => {
  const directory = await mkdtemp(join(tmpdir(), "native-job-missing-"));
  try {
    const result = await probeNativeJob({ imageDir: directory });
    assert.equal(result.available, false);
    assert.match(result.reason, /manifest\.json/);
    assert.match(result.reason, /scripts\/build-native-vm-image\.sh/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

vm("the native VM boots the Linux 7 release recorded in its image manifest", async () => {
  const linux = nativeImage.inputs.find(input => input.name === "linux");
  assert.match(linux.version, /^7\.\d+\.\d+$/);
  assert.equal(linux.url, `https://cdn.kernel.org/pub/linux/kernel/v7.x/linux-${linux.version}.tar.xz`);
  const result = await runNativeJob("uname", ["-r"]);
  assert.equal(result.exitCode, 0, result.stderr.toString());
  assert.equal(result.stdout.toString().trim(), linux.version);
  assert.equal(result.receipt.kernel, linux.version);
});

vm("native VM separates stdout, stderr and console and returns the exact status", async () => {
  const diagnostics = [];
  const result = await runNativeJob("sh", ["-c", "printf 'α\\n'; printf '\\000\\377' >&2; exit 42"], { onConsole: b => diagnostics.push(b) });
  assert.equal(result.exitCode, 42);
  assert.equal(result.signal, null);
  assert.equal(result.stdout.toString(), "α\n");
  assert.deepEqual(result.stderr, Buffer.of(0, 255));
  assert.equal(result.backend, "native-vm");
  assert.equal(result.imageDigest, probe.imageDigest);
  assert.ok(result.timing.bootMs > 0);
  assert.ok(Buffer.concat(diagnostics).includes("Run /init as init process"));
});

vm("native VM streams three MiB of deterministic binary input and output without translation", async () => {
  const data = Buffer.concat(Array.from({ length: 3 * 32768 }, (_, i) => createHash("sha256").update(String(i)).digest()));
  const streamed = createHash("sha256");
  let chunks = 0;
  const result = await runNativeJob("sh", ["-c", "cat; printf '\\000\\377' >&2"], {
    input: data, maxOutputBytes: 1024, onStdout: chunk => { streamed.update(chunk); chunks++; },
  });
  assert.equal(result.exitCode, 0);
  assert.ok(chunks > 1);
  assert.equal(streamed.digest("hex"), digest(data));
  assert.deepEqual(result.stdout, data.subarray(0, 1024));
  assert.deepEqual(result.stderr, Buffer.of(0, 255));
  assert.equal(result.stdoutTruncated, true);
  assert.equal(result.stderrTruncated, false);
  const empty = await runNativeJob("sh", ["-c", "cat | wc -c"], { input: new Uint8Array() });
  assert.equal(empty.exitCode, 0, empty.stderr.toString());
  assert.equal(empty.stdout.toString().trim(), "0");
  const prefix = await runNativeJob("head", ["-c", "1"], { input: data });
  assert.equal(prefix.exitCode, 0, prefix.stderr.toString());
  assert.deepEqual(prefix.stdout, data.subarray(0, 1));
});

vm("native VM preserves arguments, environment, working directory and signal status", async () => {
  const args = ["a b", "it's \"q\"", "line1\nline2", "🙂", "", Buffer.of(0x66, 0xff, 0x6f)];
  const result = await runNativeJob("sh", ["-c", `printf "%s|%s\\n" "$VALUE" "$PWD"
for arg do printf '%s' "$arg" | sha256sum | cut -c1-64; done
kill -KILL $$`, "sh", ...args], { env: { VALUE: "x\ny" }, cwd: "/tmp" });
  assert.equal(result.stdout.toString(), ["x\ny|/tmp", ...args.map(digest), ""].join("\n"));
  assert.equal(result.exitCode, null);
  assert.equal(result.signal, "SIGKILL");
  assert.equal(result.signalNumber, 9);

  const terminated = await runNativeJob("sh", ["-c", "kill -TERM $$"]);
  assert.equal(terminated.exitCode, null);
  assert.equal(terminated.signal, "SIGTERM");
});

vm("native VM cancels promptly and waits for its helper to disappear", async t => {
  const controller = new AbortController();
  const { directory } = await workDirectory(t);
  let timer;
  let started;
  let pid;
  try {
    await assert.rejects(runNativeJob("sleep", ["60"], { workDiskDir: directory, signal: controller.signal, onEvent: ({ type }) => {
      if (type !== "started") return;
      started = performance.now();
      const helper = probe.hypervisor === "vz" ? "unkernel-vz" : "qemu-system";
      pid = helperPid(helper);
      timer = setTimeout(() => controller.abort(), 200);
    } }), { name: "AbortError" });
    assert.ok(performance.now() - started < 2000);
    assert.ok(pid);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    assert.deepEqual(await readdir(directory), []);
  } finally {
    clearTimeout(timer);
  }
});

vm("native VM bounds command and readiness waits", async () => {
  await assert.rejects(runNativeJob("sleep", ["60"], { timeoutMs: 200 }), /command timed out/);
  await assert.rejects(runNativeJob("true", [], { bootTimeoutMs: 1 }), error =>
    /timed out waiting for readiness\. Last host step:/.test(error.message) && typeof error.consoleTail === "string");
});

test("Apple Virtualization gives the kernel console its own virtio device", {
  skip: probe.hypervisor === "vz" ? false : probe.reason ?? "needs Apple Virtualization",
}, async () => {
  const result = await runNativeJob("sh", ["-ec", `
    for dev in /sys/bus/virtio/devices/*; do
      if [ "$(cat "$dev/device")" = 0x0003 ]; then
        # Bit 1 is the multiport feature.
        cut -c 2 "$dev/features"
      fi
    done
    cat /sys/class/tty/console/active
  `]);
  assert.equal(result.exitCode, 0, result.stderr.toString());
  assert.deepEqual(result.stdout.toString().trim().split("\n").sort(), ["0", "1", "hvc0"]);
});

test("a KVM job's default readiness deadline is 60 seconds under CPU load", {
  skip: probe.hypervisor === "kvm" ? false : `hypervisor is ${probe.hypervisor ?? "unavailable"}`,
}, async t => {
  const workers = Array.from({ length: 4 }, () => spawn(process.execPath, ["-e", `
    process.stdout.write("ready\\n");
    const end = performance.now() + 3000;
    while (performance.now() < end) {}
  `], { stdio: ["ignore", "pipe", "inherit"] }));
  const exited = workers.map(child => once(child, "close"));
  try {
    await Promise.all(workers.map((child, index) => Promise.race([
      once(child.stdout, "data"),
      exited[index].then(() => assert.fail("CPU load worker exited before startup")),
    ])));
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const boot = elapsed => runNativeJob("true", [], { cpus: 1, memoryMiB: 512, onEvent({ type }) {
      // Advance the boot timer just after spawn without adding a wall-clock delay to the suite.
      if (type === "boot") queueMicrotask(() => t.mock.timers.tick(elapsed));
    } });
    assert.equal((await boot(59_000)).exitCode, 0);
    await assert.rejects(boot(60_000), error =>
      /timed out waiting for readiness/.test(error.message) && typeof error.consoleTail === "string");
  } finally {
    for (const child of workers) child.kill();
    await Promise.all(exited);
  }
});

vm("native VM reports a guest kernel panic with its console tail", async () => {
  await assert.rejects(runNativeJob("sh", ["-ec", "echo 'PID 1 diagnostic' > /proc/1/fd/2; printf c > /proc/sysrq-trigger"]), error => {
    assert.match(error.message, /kernel panicked/);
    assert.match(error.consoleTail, /PID 1 diagnostic/);
    assert.match(error.consoleTail, /Kernel panic - not syncing:/);
    return true;
  });
});

vm("six native jobs run concurrently with separate streams", async () => {
  const ids = Array.from({ length: 6 }, (_, i) => String(i));
  const jobs = ids.map(id => runNativeJob("printf", ["%s", id], { memoryMiB: 256 }));
  const results = await Promise.all(jobs);
  assert.deepEqual(results.map(result => result.exitCode), ids.map(() => 0));
  assert.deepEqual(results.map(result => result.stdout.toString()), ids);
  const helper = probe.hypervisor === "vz" ? "unkernel-vz" : "qemu-system";
  assert.equal(helperPid(helper), undefined);
});

vm("native VM shares a host directory in both directions with calling-user ownership", async () => {
  const directory = await mkdtemp(join(tmpdir(), "native-job-share-"));
  try {
    const data = Buffer.alloc(70_000, 10);
    data.set([0, 9, 10, 255]);
    await writeFile(join(directory, "in"), data);
    await writeFile(join(directory, "copy"), "#!/bin/sh\ncp in out; sha256sum out\n", { mode: 0o755 });
    const result = await runNativeJob("copy", [],
      { cwd: "/work", env: { PATH: ".:/bin" }, mounts: [{ host: directory, guest: "/work" }] });
    assert.equal(result.exitCode, 0, result.stderr.toString());
    assert.equal(result.stdout.toString().split(" ")[0], digest(data));
    assert.deepEqual(await readFile(join(directory, "out")), data);
    assert.equal((await stat(join(directory, "out"))).uid, process.getuid());
    const different = await runNativeJob("sh", ["-ec", "head -c 123457 /dev/urandom > other; sha256sum other"],
      { cwd: "/work", mounts: [{ host: directory, guest: "/work" }] });
    assert.equal(different.exitCode, 0, different.stderr.toString());
    const other = await readFile(join(directory, "other"));
    assert.equal(other.length, 123457);
    assert.equal(different.stdout.toString().split(" ")[0], digest(other));
    const readonly = await runNativeJob("sh", ["-ec", "cat in; touch denied"],
      { cwd: "/work", mounts: [{ host: directory, guest: "/work", readOnly: true }] });
    assert.notEqual(readonly.exitCode, 0);
    assert.deepEqual(readonly.stdout, data);
    await assert.rejects(stat(join(directory, "denied")), { code: "ENOENT" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a running native guest sees host mount edits within 1.5 seconds", {
  skip: !probe.available && "needs KVM",
  timeout: 70_000,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), "fabric-mount-live-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, "existing"), "old");
  await writeFile(join(directory, "staging"), "new");
  const ready = Promise.withResolvers();
  let output = "", observed;
  const guest = runNativeJob("sh", ["-ec", `
    test "$(cat existing)" = old
    test "$(stat -c %s existing)" = 3
    test ! -e added
    echo ready
    while true; do
      if [ "$(stat -c %s existing)" = 7 ] && [ "$(cat existing)" = updated ] &&
         [ -e added ] && [ "$(cat added)" = new ]; then
        echo observed
        exit 0
      fi
      sleep 0.05
    done
  `], {
    cwd: "/work", mounts: [{ host: directory, guest: "/work", readOnly: true }],
    timeoutMs: 6000, signal: t.signal,
    onStdout(chunk) {
      output += chunk.toString();
      if (output.includes("ready\n")) ready.resolve();
      if (output.includes("observed\n")) observed ??= performance.now();
    },
  });
  await Promise.race([ready.promise, guest.then(result => {
    assert.ok(output.includes("ready\n"), result.stderr.toString());
  })]);
  const changed = performance.now();
  await writeFile(join(directory, "existing"), "updated");
  await rename(join(directory, "staging"), join(directory, "added"));
  const result = await guest;
  assert.equal(result.exitCode, 0, result.stderr.toString());
  const elapsed = observed === undefined ? Infinity : observed - changed;
  assert.ok(elapsed <= 1500, `Host edits appeared after ${elapsed} ms`);
  t.diagnostic(`${probe.hypervisor}: observed host changes in ${elapsed.toFixed(1)} ms`);
});

vm("concurrent 9P reads keep the live export connected across empty virtio buffers", async t => {
  const directory = await mkdtemp(join(tmpdir(), "fabric-export-read-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const files = [65510, 65536, 262144].map((size, i) => Buffer.alloc(size, i + 1));
  await Promise.all(files.map((data, i) => writeFile(join(directory, String(i)), data)));
  await writeFile(join(directory, "sums"), files.map((data, i) => digest(data) + "  " + i + "\n").join(""));
  const result = await runNativeJob("sh", ["-ec", `
cd /workspace
for reader in 1 2 3 4; do
  (for pass in 1 2 3 4; do sha256sum -c sums >/dev/null || exit 1; done; echo done) &
done
wait
sha256sum -c sums >/dev/null
`], { cpus: 2, memoryMiB: 256, exportMounts: [{ fs: nodeFs(directory), guest: "/workspace" }], signal: t.signal });
  assert.equal(result.exitCode, 0, result.stderr.toString());
  assert.equal(result.stdout.toString(), "done\n".repeat(4), result.stderr.toString());
});

vm("a one-vCPU guest starts a command that lives on its export mount", async t => {
  const directory = await mkdtemp(join(tmpdir(), "fabric-export-exec-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, "write"), '#!/bin/sh\necho written > /x/proof; cat /x/proof\n', { mode: 0o755 });
  const result = await runNativeJob("/x/write", [], { cpus: 1, memoryMiB: 256, exportMounts: [{ fs: nodeFs(directory), guest: "/x" }] });
  assert.equal(result.exitCode, 0, result.stderr.toString());
  assert.equal(result.stdout.toString(), "written\n");
  assert.equal(await readFile(join(directory, "proof"), "utf8"), "written\n");
});

vm("a disk written by one guest is read read-only by the next, each found by its serial", async () => {
  const directory = await mkdtemp(join(tmpdir(), "native-job-disk-"));
  try {
    const [scratch, other] = [join(directory, "scratch.img"), join(directory, "other.img")];
    await writeFile(scratch, Buffer.alloc(1 << 20));
    await writeFile(other, Buffer.alloc(1 << 20, "o"));
    const find = 'for d in /sys/block/vd*; do if [ "$(cat "$d/serial")" = scratch ]; then dev=/dev/${d##*/}; fi; done';
    const written = await runNativeJob("sh", ["-ec", `${find}; printf fabric-disk | dd of="$dev" conv=fsync 2>/dev/null`], { disks: [
      { host: other, serial: "other", readOnly: true }, { host: scratch, serial: "scratch", readOnly: false }] });
    assert.equal(written.exitCode, 0, written.stderr.toString());
    const afterWrite = await readFile(scratch);
    assert.equal(afterWrite.subarray(0, 11).toString(), "fabric-disk");
    const read = await runNativeJob("sh", ["-c",
      `${find}; head -c 11 "$dev"; cat "/sys/block/\${dev##*/}/ro"; printf x | dd of="$dev" conv=fsync 2>/dev/null; echo "write $?"`], { disks: [
      { host: scratch, serial: "scratch", readOnly: true }, { host: other, serial: "other", readOnly: true }] });
    assert.equal(read.stdout.toString(), "fabric-disk1\nwrite 1\n", read.stderr.toString());
    assert.equal(digest(await readFile(scratch)), digest(afterWrite));
    assert.equal(digest(await readFile(other)), digest(Buffer.alloc(1 << 20, "o")));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

const MiB = 2 ** 20;

async function workDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), "native-job-work-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { directory, disks: await openWorkDisks(directory, { floorBytes: 0 }) };
}

test("KVM publishes and reads back 1 MiB checkpoint shards under guest memory pressure", {
  skip: !probe.available ? probe.reason : probe.hypervisor !== "kvm" && "needs KVM",
}, async t => {
  const { directory, disks } = await workDirectory(t);
  execFileSync("cc", ["-O2", "-static", "-o", join(directory, "hold-memory"),
    fileURLToPath(new URL("./fixtures/hold-guest-memory.c", import.meta.url))]);
  const shard = Buffer.alloc(MiB);
  for (let offset = 0; offset < shard.length; offset += 4) shard.writeUInt32LE(offset, offset);
  await writeFile(join(directory, "source"), shard);
  const fs = nodeFs(directory);
  const sizes = { read: 0, write: 0 };
  const observed = {
    ...fs,
    async open(path, flags) {
      const file = await fs.open(path, flags);
      if (path !== "/shard.bin") return file;
      return {
        ...file,
        read(offset, length) {
          sizes.read = Math.max(sizes.read, length);
          return file.read(offset, length);
        },
      };
    },
    async create(path, mode, flags) {
      const file = await fs.create(path, mode, flags);
      if (path !== "/shard.part") return file;
      return {
        ...file,
        write(offset, bytes) {
          sizes.write = Math.max(sizes.write, bytes.length);
          return file.write(offset, bytes);
        },
      };
    },
  };
  for (let boot = 0; boot < 6; ++boot) {
    sizes.read = sizes.write = 0;
    const result = await runNativeJob("sh", ["-ec", `
cp /export/hold-memory /tmp/hold-memory
chmod +x /tmp/hold-memory
cp /export/source /tmp/source
mkfifo /tmp/hold
exec 3<>/tmp/hold
/tmp/hold-memory </tmp/hold 3<&- >/tmp/ready &
hold=$!
trap 'rc=$?; if [ "$rc" -ne 0 ]; then dmesg | tail -120; fi; printf q >&3; wait "$hold"' EXIT
until [ -s /tmp/ready ]; do kill -0 "$hold"; sleep .05; done
cat /tmp/ready
awk '$2 == "/export" && $3 == "9p" { print $4 }' /proc/mounts
dd if=/dev/zero of=/tmp/checkpoint bs=1048576 count=416
dd if=/tmp/source of=/tmp/checkpoint conv=notrunc bs=1048576 count=1
sync
sha256sum /tmp/checkpoint
for turn in $(seq 1 24); do
  dd if=/tmp/checkpoint of=/export/shard.part bs=1048576 count=1
  mv /export/shard.part /export/shard.bin
  dd if=/export/shard.bin of=/tmp/readback bs=1048576 iflag=fullblock count=1
  cmp /tmp/readback /tmp/source
done
`], {
      cpus: 2, memoryMiB: 384, workDisk: await disks.allocate(512, t.signal),
      exportMounts: [{ fs: observed, guest: "/export" }], signal: t.signal,
    });
    assert.equal(result.exitCode, 0, result.stdout.toString() + result.stderr.toString());
    assert.match(result.stdout.toString(), /^ready$/m);
    assert.match(result.stdout.toString(), /(?:^|,)msize=1048576,trans=fd,/m);
    assert.deepEqual(await readFile(join(directory, "shard.bin")), shard);
    assert.equal(sizes.write, MiB - 24);
    assert.equal(sizes.read, MiB - 24);
  }
});

async function diskOccurrences(file, text) {
  const buffer = Buffer.allocUnsafe(MiB);
  let count = 0, carry = "";
  for (let position = 0; ; ) {
    const { bytesRead } = await file.read(buffer, 0, buffer.length, position);
    if (!bytesRead) return count;
    position += bytesRead;
    const data = carry + buffer.toString("latin1", 0, bytesRead);
    let start = 0, match;
    while ((match = data.indexOf(text, start)) !== -1) {
      count++;
      start = match + text.length;
    }
    carry = data.slice(Math.max(start, data.length - text.length + 1));
  }
}

vm("a plain guest writes to its work disk: more than its memory, up to the disk's size, and the host finds the bytes there", async t => {
  const { directory, disks } = await workDirectory(t);
  const disk = await disks.allocate(1024, t.signal);
  const held = await open(disk.path, "r");
  t.after(() => held.close());
  const line = "fabric work disk line\n", bytes = 768 * MiB, marker = `marker-${randomUUID()}`;
  const expected = createHash("sha256");
  for (let left = bytes; left > 0;) {
    const block = Buffer.from(line.repeat(4096)).subarray(0, left);
    expected.update(block);
    left -= block.length;
  }
  assert.equal(Buffer.byteLength(line.repeat(4096)) % line.length, 0);
  const result = await runNativeJob("sh", ["-c", `set -e
awk '$3 == "tmpfs" { print "tmpfs", $2 }' /proc/mounts
stat -c '%a %n' / /tmp /var/tmp /dev/shm
df -k /tmp | awk 'NR == 2 { print "tmp", $1, ($2 > 870000 && $2 <= 1048576) }'
df -k / | awk 'NR == 2 { print "root", $1, ($2 > 870000 && $2 <= 1048576) }'
awk '/MemTotal/ { print "memory below disk", $2 < 600000 }' /proc/meminfo
yes 'fabric work disk line' | head -c ${bytes} > /tmp/big
sha256sum /tmp/big | cut -d' ' -f1
if dd if=/dev/zero of=/var/tmp/fill bs=1048576 2>/dev/shm/fill.err; then echo "the fill fit"; fi
grep -o 'No space left on device' /dev/shm/fill.err | head -n 1
rm /var/tmp/fill
echo ${marker} > /tmp/marker
mkfifo /tmp/fifo; test -p /tmp/fifo && echo fifo
ln /tmp/marker /tmp/link; mv /tmp/link /var/tmp/moved; cat /var/tmp/moved
echo ${marker}-root > /at-root; cat /at-root
ls /init
sync
`], { workDisk: disk, memoryMiB: 512, timeoutMs: 300_000 });
  assert.equal(result.exitCode, 0, result.stderr.toString());
  assert.deepEqual(result.stdout.toString().trimEnd().split("\n"), [
    "tmpfs /dev/shm",
    "755 /", "1777 /tmp", "1777 /var/tmp", "1777 /dev/shm",
    "tmp overlay 1", "root overlay 1", "memory below disk 1",
    expected.digest("hex"),
    "No space left on device",
    "fifo", marker, `${marker}-root`, "/init",
  ]);
  assert.deepEqual(await readdir(directory), []);
  const after = await held.stat();
  assert.equal(after.nlink, 0);
  assert.ok(after.blocks * 512 >= disk.bytes, `the guest's deletions returned blocks to the host: ${after.blocks * 512} of ${disk.bytes} bytes remain`);
  assert.ok(await diskOccurrences(held, marker) >= 2, "the marker files are on the host's disk file");
  // A line that straddles two of the file's extents is not one line in the raw image.
  const lines = await diskOccurrences(held, line);
  assert.ok(lines >= 0.99 * bytes / line.length, `${lines} of ${bytes / line.length} lines of the large file are on the host's disk file`);
});

vm("a guest formats a work disk when the host assigns it the format step", async t => {
  const { directory } = await workDirectory(t);
  const disk = { path: join(directory, "blank.img"), bytes: 64 * MiB, filesystem: { madeBy: "guest" } };
  await writeFile(disk.path, Buffer.alloc(disk.bytes), { mode: 0o600 });
  const held = await open(disk.path, "r");
  t.after(() => held.close());
  const marker = `marker-${randomUUID()}`;
  const result = await runNativeJob("sh", ["-c", `df -k /tmp | awk 'NR == 2 { print $1, ($2 > 50000 && $2 <= 65536) }'
stat -f -c '%c' /tmp; echo ${marker} > /tmp/marker; mkfifo /tmp/fifo; test -p /tmp/fifo && echo fifo
# Where the filesystem refuses the call, BusyBox fallocate writes to every block instead. Count what reaches the disk.
for d in /sys/block/vd*; do if [ "$(cat "$d/serial")" = fabric-work ]; then stat=$d/stat; fi; done
sync; before=$(awk '{ print $7 }' $stat); fallocate -l 33554432 /tmp/reserved; sync
stat -c '%s' /tmp/reserved; awk -v before=$before '{ print (($7 - before) * 512 < 4194304) ? "reserved" : "written" }' $stat; sync`], { workDisk: disk });
  assert.equal(result.stdout.toString(), "overlay 1\n8192\nfifo\n33554432\nreserved\n", result.stderr.toString());
  assert.deepEqual(await readdir(directory), []);
  assert.equal(await diskOccurrences(held, marker), 1);
});

vm("a guest that discards and trims its whole work disk returns no block to the host", async t => {
  const { disks } = await workDirectory(t);
  const disk = await disks.allocate(64, t.signal);
  const held = await open(disk.path, "r");
  t.after(() => held.close());
  const result = await runNativeJob("sh", ["-c", `for d in /sys/block/vd*; do if [ "$(cat "$d/serial")" = fabric-work ]; then dev=/dev/\${d##*/}; fi; done
head -c 33554432 /dev/urandom > /tmp/data; rm /tmp/data; sync
# Writing into the middle of a small preallocated file makes ext4 zero the rest of it on the device.
i=0; while [ $i -lt 64 ]; do fallocate -l 16384 /tmp/hole$i; echo x | dd of=/tmp/hole$i bs=4096 seek=1 conv=notrunc 2>/dev/null; i=$((i + 1)); done; sync
cd "/sys/block/\${dev##*/}/queue"; cat discard_max_bytes write_zeroes_max_bytes max_sectors_kb; cd /
fstrim / 2>/dev/null; fstrim /tmp 2>/dev/null
blkdiscard "$dev" 2>/dev/null; echo "discard $?"`], { workDisk: disk });
  const output = result.stdout.toString();
  if (probe.hypervisor === "kvm") assert.equal(output, "0\n0\n1024\ndiscard 1\n", result.stderr.toString());
  else assert.match(output, /^\d+\n\d+\n1024\ndiscard 1\n$/, result.stderr.toString());
  const after = await held.stat();
  assert.ok(after.blocks * 512 >= disk.bytes, `${after.blocks * 512} of ${disk.bytes} bytes remain allocated`);
});

test("a VM whose process is killed takes its work disk with it", {
  skip: probe.hypervisor === "kvm" ? false : "needs KVM, where the host sees which files the VM holds open",
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), "native-job-work-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const owner = spawn(process.execPath, ["--input-type=module", "-e", `
    import { runNativeJob } from "@fabric/guest/native-job";
    await runNativeJob("sleep", ["600"], { workDiskDir: process.argv[1], workDiskMiB: 64, timeoutMs: 700_000,
      onEvent: ({ type }) => { if (type === "started") process.stdout.write("started\\n"); } });
  `, directory], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => owner.kill("SIGKILL"));
  await once(owner.stdout, "data");
  while ((await readdir(directory)).length) await new Promise(resolve => setImmediate(resolve));
  let qemu;
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    let fields;
    try { fields = readFileSync(`/proc/${entry}/stat`, "utf8"); } catch { continue; }
    if (Number(fields.slice(fields.lastIndexOf(")") + 2).split(" ")[1]) === owner.pid) qemu = Number(entry);
  }
  assert.ok(qemu, "the VM is a child of the process that started it");
  const open = readdirSync(`/proc/${qemu}/fd`).map(descriptor => {
    try { return readlinkSync(`/proc/${qemu}/fd/${descriptor}`); } catch { return ""; }
  });
  assert.ok(open.some(target => target.startsWith(directory) && target.endsWith(" (deleted)")), "the running VM holds its unlinked disk");
  owner.kill("SIGKILL");
  await once(owner, "close");
  while (existsSync(`/proc/${qemu}`)) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(await readdir(directory), []);
});

vm("a guest whose work disk is not the one its host made runs nothing", async t => {
  const { directory, disks } = await workDirectory(t);
  const refused = async (change, message) => {
    const disk = await change(await disks.allocate(64, t.signal));
    const events = [];
    await assert.rejects(runNativeJob("true", [], { workDisk: disk, onEvent: ({ type }) => events.push(type) }), error => {
      assert.equal(error.stage, "work", error.message);
      assert.ok(!(error instanceof FabricUnavailableError), "a disk failure is not a missing backend, so no caller falls back to Wasm");
      assert.match(error.message, message);
      return true;
    });
    assert.ok(events.includes("booted") && !events.includes("started"), events.join(" "));
    assert.deepEqual(await readdir(directory), []);
  };
  const disk = await disks.allocate(64, t.signal);
  const badSize = { ...disk, bytes: disk.bytes * 2 };
  const events = [];
  try {
    await assert.rejects(runNativeJob("true", [], { workDisk: badSize, onEvent: event => events.push(event.type) }),
      { name: "WorkDiskUnsupported", message: /does not hold 134217728 fully allocated bytes/ });
    assert.deepEqual(events, []);
    assert.equal((await stat(disk.path)).size, disk.bytes);
  } finally { await releaseWorkDisk(disk); }
  const other = randomUUID();
  const claimed = disk => ({ ...disk, filesystem: { madeBy: "host", uuid: other } });
  await refused(async disk => {
    if (disk.filesystem.madeBy === "guest") {
      const blank = await disks.allocate(64, t.signal);
      await using formatted = await open(blank.path, "r");
      const result = await runNativeJob("true", [], { workDisk: blank });
      assert.equal(result.exitCode, 0);
      await using target = await open(disk.path, "r+");
      await target.writeFile(await formatted.readFile());
    }
    return claimed(disk);
  }, new RegExp(`holds filesystem [0-9a-f-]{36}, not ${other}`));
  await refused(({ filesystem, ...disk }) => disk, /does not say whether its host or this guest makes its filesystem/);
  await refused(disk => ({ ...disk, filesystem: { madeBy: "host" } }), /does not say whether its host or this guest makes its filesystem/);
  await refused(async disk => {
    const file = await open(disk.path, "r+");
    try { await file.write(Buffer.alloc(2048), 0, 2048, 0); }
    finally { await file.close(); }
    return claimed(disk);
  }, /holds no ext4 filesystem/);
});

test("a native job whose work disk directory is in memory starts no VM", { skip: probe.available && process.platform === "linux" ? false : "needs a native VM and /dev/shm" }, async t => {
  const directory = await mkdtemp("/dev/shm/native-job-work-");
  t.after(() => rm(directory, { recursive: true, force: true }));
  const events = [];
  await assert.rejects(runNativeJob("true", [], { workDiskDir: directory, onEvent: ({ type }) => events.push(type) }),
    error => error instanceof WorkDiskUnsupported && !(error instanceof FabricUnavailableError));
  assert.deepEqual(events, []);
  assert.deepEqual(await readdir(directory), []);
});

test("a substituted or sparse supplied work disk is refused without boot or removing the replacement", {
  skip: !probe.available ? probe.reason : process.platform !== "linux" && "needs KVM",
}, async t => {
  const { directory, disks } = await workDirectory(t);
  const memory = await mkdtemp("/dev/shm/fabric-work-leaf-");
  t.after(() => rm(memory, { recursive: true, force: true }));
  const blank = join(memory, "empty");
  await writeFile(blank, "");
  for (const kind of ["sparse", "memory", "substitute"]) {
    const work = await disks.allocate(16, t.signal);
    const moved = join(directory, "original-" + kind);
    await rename(work.path, moved);
    if (kind === "memory") await symlink(blank, work.path);
    else if (kind === "substitute") await writeFile(work.path, Buffer.alloc(work.bytes));
    else {
      await writeFile(work.path, "");
      await truncate(work.path, work.bytes);
    }
    const events = [];
    await assert.rejects(runNativeJob("true", [], { workDisk: kind === "substitute" ? work : { ...work },
      onEvent: event => events.push(event.type) }), WorkDiskUnsupported);
    assert.deepEqual(events, []);
    assert.ok(existsSync(work.path));
    assert.equal((await stat(blank)).size, 0);
    await releaseWorkDisk(work);
    assert.ok(existsSync(work.path));
  }
});

vm("native guests get a default route and resolver only with direct networking", async t => {
  const shared = await mkdtemp(join(tmpdir(), "native-job-direct-mount-"));
  t.after(() => rm(shared, { recursive: true, force: true }));
  const inspect = async options => {
    const result = await runNativeJob("sh", ["-ec", `
      ls /sys/class/net
      ip -4 route show default
      if test -r /etc/resolv.conf; then cat /etc/resolv.conf; fi
    `], options);
    assert.equal(result.exitCode, 0, result.stderr.toString());
    return result.stdout.toString();
  };
  assert.equal((await inspect({})).trim(), "lo");
  const direct = await inspect({ network: "direct" });
  assert.match(direct, /^default via \S+ dev (?!lo\b)\S+/m);
  assert.match(direct, /^nameserver\s+(?!127\.)\d+(?:\.\d+){3}/m);
  if (probe.hypervisor === "vz") {
    const gateway = /^default via (\S+)/m.exec(direct)[1];
    assert.equal(/^nameserver\s+(\S+)/m.exec(direct)[1], gateway);
  }
  assert.equal((await inspect({ network: "isolated" })).trim(), "lo");
  await assert.rejects(inspect({ network: "direct", mounts: [{ host: shared, guest: "/etc/resolv.conf", readOnly: true }] }),
    /Direct networking cannot mount \/etc\/resolv\.conf/);
  const mounted = await inspect({ network: "direct", mounts: [{ host: shared, guest: "/etc/resolv.conf.d", readOnly: true }] });
  assert.match(mounted, /^default via \S+ dev (?!lo\b)\S+/m);
  assert.match(mounted, /^nameserver\s+(?!127\.)\d+(?:\.\d+){3}/m);
});

vm("the guest's loopback interface has ::1 and a process lists its children", async () => {
  const result = await runNativeJob("sh", ["-c", "cat /proc/net/if_inet6; sleep 1 & cat /proc/$$/task/$$/children"]);
  assert.equal(result.exitCode, 0, result.stderr.toString());
  const [address, children] = result.stdout.toString().split("\n");
  assert.match(address, /^00000000000000000000000000000001 01 80 10 80 +lo$/);
  assert.match(children, /^(\d+ )+$/);
});

vm("PID 1 reaps a process the command orphaned and still reports the command's own status", async () => {
  const result = await runNativeJob("sh", ["-c", `( sleep 0.3 & echo $! ) > /tmp/orphan
pid=$(cat /tmp/orphan)
grep PPid /proc/$pid/status
sleep 1
if [ -e /proc/$pid ]; then echo "left in state $(cut -d' ' -f3 /proc/$pid/stat)"; else echo reaped; fi
exit 7`]);
  assert.equal(result.stdout.toString(), "PPid:\t1\nreaped\n", result.stderr.toString());
  assert.equal(result.exitCode, 7);
  assert.equal(result.signal, null);
});

vm("the guest mounts cgroup v2 and its agent reports the CPUs and memory the guest sees", async () => {
  const result = await runNativeJob("cat", ["/proc/self/cgroup", "/sys/fs/cgroup/cgroup.controllers"], { cpus: 2, memoryMiB: 1536 });
  assert.equal(result.exitCode, 0, result.stderr.toString());
  const [membership, controllers] = result.stdout.toString().split("\n");
  assert.equal(membership, "0::/");
  for (const controller of ["cpuset", "memory", "pids"]) assert.ok(controllers.split(" ").includes(controller), controllers);
  const { online, onlineCpus, linuxMemTotalMiB } = result.observed;
  assert.deepEqual([online, onlineCpus], ["0-1", 2]);
  assert.ok(linuxMemTotalMiB > 1300 && linuxMemTotalMiB <= 1536, `MemTotal ${linuxMemTotalMiB} MiB`);
});

vm("a command that is missing or cannot be executed exits as it would under a shell", async () => {
  const missing = await runNativeJob("no-such-command", [], { cpus: 1 });
  assert.equal(missing.exitCode, 127);
  assert.equal(missing.stderr.toString(), "fabric: no-such-command: command not found\n");
  assert.equal(missing.observed.onlineCpus, 1);
  assert.equal((await runNativeJob("/bin/missing")).exitCode, 127);
  const directory = await runNativeJob("./tmp", [], { cwd: "/" });
  assert.equal(directory.exitCode, 126);
  assert.equal(directory.stderr.toString(), "fabric: ./tmp: cannot execute\n");

  // A bare name found on PATH but not executable is 126, as is a file the kernel refuses to start.
  const tools = await mkdtemp(join(tmpdir(), "native-job-commands-"));
  try {
    await writeFile(join(tools, "tool"), "#!/bin/sh\necho ran\n", { mode: 0o644 });
    await writeFile(join(tools, "orphan"), "#!/no/such/interpreter\n", { mode: 0o755 });
    const mounts = [{ host: tools, guest: "/work", readOnly: true }];
    const bare = await runNativeJob("tool", [], { env: { PATH: "/work" }, mounts });
    assert.equal(bare.exitCode, 126);
    assert.equal(bare.stderr.toString(), "fabric: tool: cannot execute\n");
    assert.equal((await runNativeJob("/work/tool", [], { mounts })).exitCode, 126);
    const orphan = await runNativeJob("/work/orphan", [], { mounts });
    assert.equal(orphan.exitCode, 126);
    assert.equal(orphan.stderr.toString(), "fabric: /work/orphan: cannot execute: no such file or directory\n");
  } finally {
    await rm(tools, { recursive: true, force: true });
  }
});

// Node reports a kill the host refused as an error event on the child, and the escalation can emit a second one.
// A VM that cannot be killed never closes, so waiting for its close would hold the job and its admission for good.
test("a VM the host refuses to kill fails its job without waiting for a close", async () => {
  const vm = simulatedVm();
  const refusals = [];
  vm.child.kill = signal => {
    refusals.push(signal);
    vm.child.emit("error", Object.assign(new Error("kill EPERM"), { code: "EPERM" }));
    return false;
  };
  const uncaught = [];
  const record = error => uncaught.push(error);
  process.on("uncaughtException", record);
  try {
    const stop = new AbortController();
    const running = simulate(vm, { signal: stop.signal, bootTimeoutMs: 30_000 });
    vm.send(["H", hello]);
    // The host answers hello with the job frame, which is where a cancel finds it waiting.
    assert.equal((await vm.next())[0], "J");
    stop.abort(new Error("cancelled while the host refuses to kill"));
    await assert.rejects(running, /refuses to kill|kill EPERM/);
    assert.ok(refusals.length >= 1, "the job asked the VM to die");
    await afterVmCloseTurn();
    assert.deepEqual(uncaught.map(error => error.message), [], "no refusal reached the process");
  } finally {
    process.off("uncaughtException", record);
  }
});
