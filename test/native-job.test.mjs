import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { kvmUnavailable } from "@fabric/guest/linux-image";
import { frame, frames, jobPayload, probeNativeJob, qemuJobArguments, runNativeJob, validateMounts } from "@fabric/guest/native-job";

const probe = await probeNativeJob();
const vm = (name, run) => test(name, { skip: probe.available ? false : probe.reason }, run);
const digest = data => createHash("sha256").update(data).digest("hex");

test("native jobs refuse a hosts option before probing for a VM", async () => {
  await assert.rejects(runNativeJob("true", [], { hosts: 1 }), /takes no hosts option/);
});

test("native frames survive fragmentation and reject invalid lengths", async () => {
  const packet = Buffer.concat([frame("1", Buffer.from([0, 255])), frame("E")]);
  assert.deepEqual(await Array.fromAsync(frames(Readable.from([...packet].map(byte => Buffer.of(byte))))),
    [["1", Buffer.of(0, 255)], ["E", Buffer.alloc(0)]]);
  await assert.rejects(Array.fromAsync(frames(Readable.from([Buffer.of(49, 0, 255, 255, 255)]))), /length/);
  await assert.rejects(Array.fromAsync(frames(Readable.from([packet.subarray(0, -1)]))), /Incomplete/);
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
  assert.ok(args.includes("local,id=fabric0,path=/one,,two,security_model=none,readonly=on"));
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

vm("native VM separates stdout, stderr and console and returns the exact status", async () => {
  const diagnostics = [];
  const result = await runNativeJob("sh", ["-c", "printf out; printf err >&2; exit 7"], { onConsole: b => diagnostics.push(b) });
  assert.equal(result.exitCode, 7);
  assert.equal(result.signal, null);
  assert.equal(result.stdout.toString(), "out");
  assert.equal(result.stderr.toString(), "err");
  assert.equal(result.imageDigest, probe.imageDigest);
  assert.ok(Buffer.concat(diagnostics).includes("Run /init as init process"));
});

vm("native VM streams a MiB of deterministic binary input and output without translation", async () => {
  const data = Buffer.concat(Array.from({ length: 32768 }, (_, i) => createHash("sha256").update(String(i)).digest()));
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
});

vm("native VM preserves arguments, environment, working directory and signal status", async () => {
  const arg = Buffer.concat([Buffer.from("space ' \"\né"), Buffer.of(255)]);
  const result = await runNativeJob("sh", ["-c", 'printf "%s|%s|%s" "$1" "$VALUE" "$PWD"; kill -KILL $$', "sh", arg],
    { env: { VALUE: "x\ny" }, cwd: "/tmp" });
  assert.deepEqual(result.stdout, Buffer.concat([arg, Buffer.from("|x\ny|/tmp")]));
  assert.equal(result.exitCode, null);
  assert.equal(result.signal, "SIGKILL");
  assert.equal(result.signalNumber, 9);
});

vm("native VM cancels promptly and waits for its helper to disappear", async () => {
  const controller = new AbortController();
  const before = await readdir(tmpdir());
  let timer;
  let started;
  let pid;
  const { execFileSync } = await import("node:child_process");
  try {
    await assert.rejects(runNativeJob("sleep", ["60"], { signal: controller.signal, onEvent: ({ type }) => {
      if (type !== "started") return;
      started = performance.now();
      const helper = probe.hypervisor === "vz" ? "unkernel-vz" : "qemu-system";
      const children = execFileSync("ps", ["-axo", "pid=,ppid=,comm="], { encoding: "utf8" });
      for (const line of children.split("\n")) {
        const [child, parent, path] = line.trim().split(/\s+/, 3);
        if (Number(parent) === process.pid && path?.includes(helper)) pid = Number(child);
      }
      timer = setTimeout(() => controller.abort(), 200);
    } }), { name: "AbortError" });
    assert.ok(performance.now() - started < 2000);
    assert.ok(pid);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    assert.deepEqual((await readdir(tmpdir())).filter(name => /^fabric-kvm|^unkernel-image-/.test(name)),
      before.filter(name => /^fabric-kvm|^unkernel-image-/.test(name)));
  } finally {
    clearTimeout(timer);
  }
});

vm("native VM bounds command and readiness waits", async () => {
  await assert.rejects(runNativeJob("sleep", ["60"], { timeoutMs: 200 }), /command timed out/);
  await assert.rejects(runNativeJob("true", [], { bootTimeoutMs: 1 }), error =>
    /timed out waiting for readiness/.test(error.message) && typeof error.consoleTail === "string");
});

vm("native VM reports a guest kernel panic with its console tail", async () => {
  await assert.rejects(runNativeJob("sh", ["-ec", "echo 'PID 1 diagnostic' > /proc/1/fd/2; printf c > /proc/sysrq-trigger"]), error => {
    assert.match(error.message, /kernel panicked/);
    assert.match(error.consoleTail, /PID 1 diagnostic/);
    assert.match(error.consoleTail, /Kernel panic - not syncing:/);
    return true;
  });
});

vm("four native jobs run concurrently with separate streams", async () => {
  const jobs = Array.from({ length: 4 }, (_, i) => runNativeJob("printf", ["%s", String(i)], { memoryMiB: 256 }));
  assert.deepEqual((await Promise.all(jobs)).map(result => result.stdout.toString()), ["0", "1", "2", "3"]);
});

vm("native VM shares a host directory in both directions with calling-user ownership", async () => {
  const directory = await mkdtemp(join(tmpdir(), "native-job-share-"));
  try {
    const data = Buffer.of(0, 9, 10, 255);
    await writeFile(join(directory, "in"), data);
    await writeFile(join(directory, "copy"), "#!/bin/sh\ncp in out; sha256sum out\n", { mode: 0o755 });
    const result = await runNativeJob("copy", [],
      { cwd: "/work", env: { PATH: ".:/bin" }, mounts: [{ host: directory, guest: "/work" }] });
    assert.equal(result.exitCode, 0, result.stderr.toString());
    assert.equal(result.stdout.toString().split(" ")[0], digest(data));
    assert.deepEqual(await readFile(join(directory, "out")), data);
    assert.equal((await stat(join(directory, "out"))).uid, process.getuid());
    const readonly = await runNativeJob("sh", ["-ec", "cat in; touch denied"],
      { cwd: "/work", mounts: [{ host: directory, guest: "/work", readOnly: true }] });
    assert.notEqual(readonly.exitCode, 0);
    assert.deepEqual(readonly.stdout, data);
    await assert.rejects(stat(join(directory, "denied")), { code: "ENOENT" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
