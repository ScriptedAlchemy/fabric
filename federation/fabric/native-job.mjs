import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { remoteBase } from "./assets.mjs";
import { FabricUnavailableError } from "./errors.mjs";
import { checkHostCount } from "./job-options.mjs";
import { qemuArguments } from "./linux-image.mjs";
import { resolveNative } from "./native.mjs";

const execute = promisify(execFile);
const maxFrame = 1 << 20;
const defaultOutputLimit = 8 << 20;
const architecture = process.arch === "x64" ? "amd64" : process.arch;
const imageArch = architecture === "amd64" ? "x86_64" : architecture;
function helperBase(assetBase) {
  try { return remoteBase(assetBase); }
  catch (error) {
    if (assetBase !== undefined) throw error;
    return pathToFileURL(resolve("dist/node") + "/");
  }
}
const sha256 = data => createHash("sha256").update(data).digest("hex");
const json = data => JSON.parse(data.toString("utf8"));

/** @param {{imageDir?: string, assetBase?: URL|string, signal?: AbortSignal}} options */
export async function probeNativeJob({ imageDir = resolve("build/native-vm", imageArch), assetBase, signal } = {}) {
  let executable, hypervisor, action;
  try {
    signal?.throwIfAborted();
    if (process.platform === "darwin" && architecture === "arm64") {
      hypervisor = "vz";
      if (Number((await execute("sw_vers", ["-productVersion"], { signal })).stdout.split(".")[0]) < 13) {
        return { available: false, reason: "Native command VMs require macOS 13 or later" };
      }
      action = "Run node scripts/build-native.mjs to build and sign the helper";
      const helper = await resolveNative("unkernel-vz", { base: helperBase(assetBase), signal });
      if (!helper.path) return { available: false, reason: helper.reason + ". " + action };
      executable = helper.path;
      await execute("codesign", ["--verify", executable], { signal, timeout: 5000 });
      const support = JSON.parse((await execute(executable, ["probe"], { signal, timeout: 5000 })).stdout);
      if (!support.supported) {
        return { available: false, reason: "Apple Virtualization is unavailable on this host" };
      }
      if (support.nativeJobProtocol !== 1) throw new Error("The signed helper predates native job support");
    } else if (process.platform === "linux" && ["arm64", "amd64"].includes(architecture)) {
      hypervisor = "kvm";
      executable = architecture === "arm64" ? "qemu-system-aarch64" : "qemu-system-x86_64";
      action = "Install QEMU and util-linux, enable KVM and grant your user read/write access to /dev/kvm";
      await access("/dev/kvm", constants.R_OK | constants.W_OK);
      await execute("setpriv", ["--version"], { signal, timeout: 5000 });
      const check = execute(executable, ["-no-user-config", "-nodefaults", "-display", "none",
        "-accel", "kvm", "-machine", architecture === "arm64" ? "virt,gic-version=host" : "q35",
        "-cpu", "host", "-m", "128", "-S", "-qmp", "stdio"], { signal, timeout: 5000 });
      check.child.stdin.on("error", () => {});
      check.child.stdin.end('{"execute":"qmp_capabilities"}\n{"execute":"quit"}\n');
      await check;
    } else return { available: false, reason: `Unsupported native job host ${process.platform}-${process.arch}` };
    action = `Run scripts/build-native-vm-image.sh ${imageArch}`;
    imageDir = resolve(imageDir);
    const bytes = await readFile(join(imageDir, "manifest.json"), { signal });
    const manifest = json(bytes);
    if (manifest.format !== 1 || manifest.architecture !== architecture) throw new Error("Unexpected native image manifest format or architecture");
    const kernel = architecture === "arm64" ? "Image" : "bzImage";
    if (manifest.kernel !== kernel || manifest.initramfs !== "initramfs.cpio.gz" || manifest.agentProtocol !== 1) {
      throw new Error("Unexpected native image kernel, initramfs or agent protocol");
    }
    for (const name of [kernel, manifest.initramfs]) {
      const file = await readFile(join(imageDir, name), { signal });
      const entry = manifest.files?.[name];
      if (file.length !== entry?.bytes || sha256(file) !== entry.sha256) throw new Error(`${name} does not match its manifest`);
    }
    return { available: true, hypervisor, executable, imageDir, kernel, imageDigest: sha256(bytes) };
  } catch (error) {
    signal?.throwIfAborted();
    return { available: false, reason: `${error.message}. ${action ?? "Check local virtualization support"}` };
  }
}

function bytes(value, label) {
  if (typeof value !== "string" && !(value instanceof Uint8Array)) throw new TypeError(`${label} must be a string or bytes`);
  const result = Buffer.from(value);
  if (result.includes(0)) throw new TypeError(`${label} contains a NUL byte`);
  return result;
}

export function jobPayload(command, args, { env = {}, cwd = "/", user, input } = {}, mounts = []) {
  const file = bytes(command, "command");
  if (!file.length || !Array.isArray(args)) throw new TypeError("A native job requires a command and an argument array");
  const environment = Object.entries({ PATH: "/bin", ...env }).map(([key, value]) => {
    if (!key || key.includes("=")) throw new TypeError("Invalid environment variable name");
    return Buffer.concat([bytes(key + "=", "environment key"), bytes(value, key)]).toString("base64");
  });
  return Buffer.from(JSON.stringify({
    argv: [file, ...args.map(arg => bytes(arg, "argument"))].map(arg => arg.toString("base64")),
    env: environment, cwd: bytes(cwd, "cwd").toString("base64"), user: user === undefined ? user : String(user), stdin: input !== undefined, mounts,
  }));
}

export async function validateMounts(mounts) {
  const paths = new Set();
  return Promise.all(mounts.map(async ({ host, guest, readOnly = false }, index) => {
    if (typeof guest !== "string" || !guest.startsWith("/") || guest.includes("\0") ||
        guest.slice(1).split("/").some(part => !part || part === "." || part === "..") || paths.has(guest)) {
      throw new TypeError(`Invalid or duplicated guest mount path ${guest}`);
    }
    paths.add(guest);
    if (typeof readOnly !== "boolean") throw new TypeError("readOnly must be a boolean");
    host = resolve(host);
    if (!(await stat(host)).isDirectory()) throw new TypeError(`${host} is not a directory`);
    return { host, path: guest, tag: `fabric${index}`, readOnly };
  }));
}

export function qemuJobArguments(arch, image, mounts = []) {
  const args = qemuArguments(arch, image);
  args.push("-chardev", "socket,id=control,fd=3", "-device", "virtserialport,chardev=control,name=fabric.control",
    "-object", "rng-random,id=rng,filename=/dev/urandom", "-device", "virtio-rng-pci,rng=rng");
  for (const { tag, host, readOnly } of mounts) {
    args.push("-fsdev", `local,id=${tag},path=${host.replaceAll(",", ",,")},security_model=none${readOnly ? ",readonly=on" : ""}`,
      "-device", `virtio-9p-pci,fsdev=${tag},mount_tag=${tag}`);
  }
  return args;
}

export function frame(kind, payload = Buffer.alloc(0)) {
  if (payload.length > maxFrame) throw new RangeError("Native job frame exceeds 1 MiB");
  const header = Buffer.alloc(5);
  header[0] = kind.charCodeAt(0);
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

export async function* frames(stream) {
  let pending = Buffer.alloc(0);
  for await (const chunk of stream) {
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    while (pending.length >= 5) {
      const size = pending.readUInt32BE(1);
      if (size > maxFrame) throw new Error("Invalid native job frame length");
      if (pending.length < 5 + size) break;
      yield [String.fromCharCode(pending[0]), pending.subarray(5, 5 + size)];
      pending = pending.subarray(5 + size);
    }
  }
  if (pending.length) throw new Error("Incomplete native job frame");
}

async function sendJob(stream, payload, input) {
  const send = data => new Promise((resolve, reject) => stream.write(data, error => error ? reject(error) : resolve()));
  await send(frame("J", payload));
  if (input === undefined) return;
  const data = Buffer.from(input);
  for (let offset = 0; offset < data.length; offset += 32768) await send(frame("I", data.subarray(offset, offset + 32768)));
  await send(frame("E"));
}

/**
 * Run one command in a local Linux VM. Output callbacks receive Buffer chunks and
 * collection keeps at most maxOutputBytes per stream (8 MiB by default).
 * @param {string|Uint8Array} command
 * @param {(string|Uint8Array)[]} args
 * @param {{imageDir?: string, assetBase?: URL|string, cpus?: number, memoryMiB?: number,
 *   cwd?: string, env?: Record<string,string|Uint8Array>, user?: string|number, input?: string|Uint8Array,
 *   signal?: AbortSignal, timeoutMs?: number, bootTimeoutMs?: number, maxOutputBytes?: number,
 *   mounts?: {host:string,guest:string,readOnly?:boolean}[],
 *   onStdout?: (data:Buffer)=>void, onStderr?: (data:Buffer)=>void, onConsole?: (data:Buffer)=>void,
 *   onEvent?: (event:object)=>void, hosts?: number|"auto"}} options
 */
export async function runNativeJob(command, args = [], options = {}) {
  const { cpus = 1, memoryMiB = 768, signal, timeoutMs = 60000, bootTimeoutMs = 15000,
    maxOutputBytes = defaultOutputLimit, input, onStdout, onStderr, onConsole, onEvent } = options;
  checkHostCount(options.hosts);
  if (![cpus, memoryMiB, timeoutMs, bootTimeoutMs].every(n => Number.isSafeInteger(n) && n > 0) ||
      !Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 0) throw new RangeError("Invalid native job resource limit");
  if (input !== undefined && typeof input !== "string" && !(input instanceof Uint8Array)) throw new TypeError("input must be a string or bytes");
  signal?.throwIfAborted();
  const mounts = await validateMounts(options.mounts ?? []);
  jobPayload(command, args, options);
  const probe = await probeNativeJob(options);
  if (!probe.available) throw new FabricUnavailableError("native-vm", probe.reason);
  const { executable, hypervisor, imageDir, kernel, imageDigest } = probe;
  const vz = hypervisor === "vz";
  const image = { kernel: join(imageDir, kernel), initrd: join(imageDir, "initramfs.cpio.gz"),
    append: "console=hvc0 panic=1", cpus, memoryMiB };
  const payload = jobPayload(command, args, options, mounts.map(({ tag, path, readOnly }) => ({
    tag, path, readOnly, type: vz ? "virtiofs" : "9p",
  })));
  if (payload.length > maxFrame) throw new RangeError("Native job frame exceeds 1 MiB");
  const vmArgs = vz
    ? ["boot", "--job", "1", "--kernel", image.kernel, "--initrd", image.initrd, "--append", image.append,
      "--cpus", String(cpus), "--memory-mib", String(memoryMiB), "--shares", JSON.stringify(mounts)]
    : ["--pdeathsig", "KILL", "--", "sh", "-c", 'test "$PPID" = "$1" || exit 1; shift; exec "$@"',
      "fabric-kvm", String(process.pid), executable, ...qemuJobArguments(process.arch, image, mounts)];
  signal?.throwIfAborted();
  const emit = (type, fields = {}) => { try { onEvent?.({ type, ...fields }); } catch {} };
  emit("boot", { cpus, memoryMiB, hosts: 1 });
  const start = performance.now();
  const child = spawn(vz ? executable : "setpriv", vmArgs, { stdio: vz
    ? ["pipe", "pipe", "pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe", "pipe"] });
  let tail = Buffer.alloc(0), bootMs, hello, report, failure, runTimer, sending = false;
  const stop = error => {
    failure ??= error;
    child.kill("SIGKILL");
  };
  const abort = () => stop(signal.reason);
  const bootTimer = setTimeout(() => stop(new Error("Native VM timed out waiting for readiness")), bootTimeoutMs);
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  const closed = new Promise(resolve => child.once("close", resolve));
  child.once("error", stop);
  for (const stream of [child.stdout, child.stderr]) stream.on("data", data => {
    tail = Buffer.concat([tail, data]).subarray(-8192);
    if (tail.includes("Kernel panic - not syncing:")) stop(new Error("Native VM kernel panicked"));
    try { onConsole?.(Buffer.from(data)); } catch (error) { stop(error); }
  });
  const writer = child.stdio[3];
  const reader = vz ? child.stdio[4] : writer;
  writer.on("error", error => { if (!sending) stop(error); });
  const output = { "1": { chunks: [], size: 0, truncated: false, callback: onStdout },
    "2": { chunks: [], size: 0, truncated: false, callback: onStderr } };
  let stopStarted;
  try {
    for await (const [kind, data] of frames(reader)) {
      if (kind === "H" && !hello) {
        hello = json(data);
        if (hello.protocol !== 1) throw new Error("Unsupported native job protocol");
        bootMs = performance.now() - start;
        clearTimeout(bootTimer);
        runTimer = setTimeout(() => stop(new Error("Native VM command timed out")), timeoutMs);
        emit("booted", { bootMs });
        emit("exec", { command, args });
        sending = true;
        sendJob(writer, payload, input).catch(error => { if (!report && child.exitCode === null && child.signalCode === null) stop(error); });
      } else if (!hello) throw new Error("Expected native VM readiness frame");
      else if (kind === "S") emit("started", json(data));
      else if (kind === "F") {
        const error = json(data);
        throw Object.assign(new Error(`${error.stage}: ${error.message}`), { code: error.code });
      } else if (kind === "X") {
        report = json(data);
        break;
      } else if (output[kind]) {
        const stream = output[kind];
        const take = Math.min(data.length, maxOutputBytes - stream.size);
        if (take) stream.chunks.push(Buffer.from(data.subarray(0, take)));
        stream.size += take;
        stream.truncated ||= take < data.length;
        stream.callback?.(Buffer.from(data));
      } else throw new Error(`Unexpected native VM frame ${kind}`);
    }
  } catch (error) {
    failure ??= error;
  } finally {
    clearTimeout(bootTimer);
    clearTimeout(runTimer);
    stopStarted = performance.now();
    emit("stop");
    stop();
    await closed;
    signal?.removeEventListener("abort", abort);
  }
  signal?.throwIfAborted();
  if (failure || !report) {
    const error = failure ?? new Error("Native VM exited before reporting a command result");
    error.consoleTail = tail.toString();
    if (error.consoleTail) error.message += "\nVM console tail:\n" + error.consoleTail;
    throw error;
  }
  const now = performance.now();
  return { command, args, backend: "native-vm", hypervisor, imageDigest, bootMs, runMs: report.wallMs,
    exitCode: report.exitCode ?? null, signal: report.signal ?? null, signalNumber: report.signalNumber,
    stdout: Buffer.concat(output["1"].chunks), stderr: Buffer.concat(output["2"].chunks),
    stdoutTruncated: output["1"].truncated, stderrTruncated: output["2"].truncated,
    placement: { mode: "local", memoryMiB, transport: { kind: "none", reason: "one host" },
      hosts: [{ name: hostname(), role: "local", cpus: [0, cpus - 1] }], guest: { requestedCpus: cpus, memoryMiB } },
    timing: { bootMs, execMs: report.wallMs, stopMs: now - stopStarted, totalMs: now - start },
    receipt: { kernel: hello.kernel, architecture: hello.arch, userMs: report.userMs,
      systemMs: report.systemMs, maxRssKiB: report.maxRssKiB } };
}
