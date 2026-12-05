import { spawn } from "node:child_process";
import { constants, createWriteStream } from "node:fs";
import { access, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { remoteBase } from "./assets.mjs";
import { FabricUnavailableError } from "./errors.mjs";
import { resolveNative } from "./native.mjs";

async function imagePath(source, directory, name, base, signal) {
  signal?.throwIfAborted();
  const path = join(directory, name);
  if (source instanceof Uint8Array || source instanceof ArrayBuffer) {
    await writeFile(path, new Uint8Array(source.buffer ?? source, source.byteOffset ?? 0, source.byteLength), { mode: 0o600, signal });
    return path;
  }
  if (!(source instanceof URL) && typeof source !== "string") throw new TypeError(`${name} must be a path, URL or image bytes`);
  const url = source instanceof URL ? source : isAbsolute(source) ? pathToFileURL(source)
    : URL.canParse(source) ? new URL(source) : new URL(source, remoteBase(base));
  if (url.protocol === "file:") {
    if (!(await stat(url)).isFile()) throw new TypeError(`${name} must be a regular file`);
    return fileURLToPath(url);
  }
  if (!["http:", "https:"].includes(url.protocol)) throw new TypeError(`Unsupported ${name} URL scheme ${url.protocol}`);
  const response = await fetch(url, { signal });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`Could not fetch ${name}: HTTP ${response.status}`);
  }
  await pipeline(response.body, createWriteStream(path, { flags: "wx", mode: 0o600 }), { signal });
  return path;
}

export function qemuArguments(arch, { kernel, initrd, root, append, cpus, memoryMiB }) {
  const args = ["-no-user-config", "-nodefaults", "-display", "none", "-nic", "none", "-monitor", "none",
    "-accel", "kvm", "-machine", arch === "arm64" ? "virt,gic-version=host" : "q35",
    "-cpu", "host", "-smp", String(cpus), "-m", String(memoryMiB), "-no-reboot",
    "-chardev", "stdio,id=console,signal=off", "-device", "virtio-serial-pci", "-device", "virtconsole,chardev=console",
    "-kernel", kernel, "-append", append];
  if (initrd) args.push("-initrd", initrd);
  if (root) args.push("-blockdev", JSON.stringify({ driver: "raw", "node-name": "rootdisk", "read-only": true,
    file: { driver: "file", filename: root, "read-only": true } }), "-device", "virtio-blk-pci,drive=rootdisk");
  return args;
}

export function serialGuest(child, { backend, signal, readyText, onConsole, cleanup, stopTimeoutMs = 2000 }) {
  const ready = Promise.withResolvers();
  ready.promise.catch(() => {});
  let marker = readyText && Buffer.from(readyText), tail = Buffer.alloc(0), stderr = "", failure, stopping = false, killTimer;
  const stop = () => {
    if (stopping || child.exitCode !== null || child.signalCode !== null) return;
    stopping = true;
    child.kill("SIGTERM");
    killTimer = setTimeout(() => child.kill("SIGKILL"), stopTimeoutMs);
    killTimer.unref();
  };
  const fail = error => {
    failure ??= error;
    ready.reject(error);
    stop();
  };
  const abort = () => fail(signal.reason);
  signal?.addEventListener("abort", abort, { once: true });
  child.once("error", fail);
  // A serial write racing guest shutdown reports EPIPE through its write callback and this event.
  child.stdin.on("error", () => {});
  child.stderr.on("data", chunk => { stderr = (stderr + chunk.toString()).slice(-8192); });
  child.stdout.on("data", chunk => {
    if (marker) {
      const data = Buffer.concat([tail, chunk]);
      if (data.includes(marker)) { marker = null; tail = null; ready.resolve(); }
      else tail = Buffer.from(data.subarray(Math.max(0, data.length - marker.length + 1)));
    }
    try { onConsole?.(chunk); } catch (error) { fail(error); }
  });
  child.once("spawn", () => { if (!marker) ready.resolve(); });
  const exited = new Promise((resolve, reject) => {
    child.once("close", (exitCode, exitSignal) => {
      clearTimeout(killTimer);
      signal?.removeEventListener("abort", abort);
      if (!failure && !stopping && (exitCode !== 0 || exitSignal)) {
        failure = new Error(`${backend} exited with ${exitSignal ?? exitCode}${stderr ? ": " + stderr.trim() : ""}`);
      }
      ready.reject(failure ?? new Error("The VM exited before its console readiness marker"));
      cleanup().then(() => failure ? reject(failure) : resolve({ backend, exitCode, signal: exitSignal }), reject);
    });
  });
  exited.catch(() => {});
  if (signal?.aborted) abort();
  return { backend, ready: ready.promise, exited, write(input) {
    if (stopping || !child.stdin.writable) return Promise.reject(new Error("The VM console is closed"));
    return new Promise((resolve, reject) => child.stdin.write(input, error => error ? reject(error) : resolve()));
  }, async stop() { stop(); await exited; } };
}

function pairArguments(pair, { kernel, initrd, root, cpus, memoryMiB, append }) {
  if (cpus !== 40) throw new RangeError("A native KVM pair uses 40 vCPUs, 20 per member");
  if (root !== undefined) throw new TypeError("The native KVM pair supports an initramfs root");
  if (!Number.isSafeInteger(memoryMiB) || memoryMiB < 128 || memoryMiB > 1048576)
    throw new RangeError("Pair RAM must be between 128 and 1048576 MiB");
  const pathOnPrimary = value => typeof value === "string" && value.length && !value.includes("\0") && !URL.canParse(value);
  if (!pathOnPrimary(kernel) || (initrd !== undefined && !pathOnPrimary(initrd)))
    throw new TypeError("Pair kernel and initrd must be staged paths on the primary member");
  const args = ["--image", kernel, "--ram-mib", String(memoryMiB), "--bootargs", append];
  if (initrd !== undefined) args.push("--initrd", initrd);
  for (const role of ["primary", "peer"]) {
    const member = pair?.[role];
    for (const [name, flag] of [["controller", "controller"], ["directory", "dir"], ["device", "device"]]) {
      if (typeof member?.[name] !== "string" || !member[name].trim() || member[name].includes("\0"))
        throw new TypeError(`Pair ${role} needs a ${name}`);
      args.push(`--${role}-${flag}`, member[name]);
    }
    for (const [name, flag, min] of [["port", "port", 1], ["gidIndex", "gid-index", 0]]) {
      if (member[name] === undefined) continue;
      if (!Number.isInteger(member[name]) || member[name] < min || member[name] > 255)
        throw new RangeError(`Invalid ${role} RDMA ${name}`);
      args.push(`--${role}-${flag}`, String(member[name]));
    }
  }
  if (pair.numa !== undefined) {
    if (typeof pair.numa !== "boolean") throw new TypeError("Pair numa must be a boolean");
    if (pair.numa && memoryMiB < 256) throw new RangeError("NUMA requires at least 256 MiB of guest RAM");
    args.push(pair.numa ? "--numa" : "--no-numa");
  }
  if (pair.rdmaPollUs !== undefined) {
    if (!Number.isInteger(pair.rdmaPollUs) || pair.rdmaPollUs < 0 || pair.rdmaPollUs > 100)
      throw new RangeError("Pair rdmaPollUs must be an integer between 0 and 100");
    args.push("--rdma-poll-us", String(pair.rdmaPollUs));
  }
  if (pair.compression !== undefined) {
    if (!["none", "lz4"].includes(pair.compression)) throw new RangeError("Pair compression must be none or lz4");
    args.push("--compression", pair.compression);
  }
  if (pair.workerPrefix !== undefined) {
    if (typeof pair.workerPrefix !== "string" || pair.workerPrefix.includes("\0")) throw new TypeError("Invalid workerPrefix");
    args.push("--worker-prefix", pair.workerPrefix);
  }
  return args;
}

export async function runLinuxImage(options = {}) {
  const { kernel, initrd, root, assetBase, kvmPair, cpus = kvmPair ? 40 : 1, memoryMiB = 768, append = kvmPair ? "console=ttyAMA0 rdinit=/init" : "console=hvc0", signal,
    readyText, onConsole, ...other } = options;
  if (Object.keys(other).length) throw new TypeError(`runLinuxImage supports one local host; unsupported options: ${Object.keys(other).join(", ")}`);
  if (!kernel) throw new TypeError("runLinuxImage needs a native Linux kernel image");
  if (![cpus, memoryMiB].every(n => Number.isSafeInteger(n) && n > 0)) throw new RangeError("cpus and memoryMiB must be positive integers");
  if (typeof append !== "string" || append.includes("\0")) throw new TypeError("Invalid kernel command line");
  if (readyText !== undefined && (typeof readyText !== "string" || !readyText)) throw new TypeError("readyText must be a nonempty string");
  if (onConsole !== undefined && typeof onConsole !== "function") throw new TypeError("onConsole must be a function");
  signal?.throwIfAborted();
  if (kvmPair !== undefined) {
    const args = pairArguments(kvmPair, { kernel, initrd, root, cpus, memoryMiB, append });
    const helper = await resolveNative("kvm-pair-launcher", { base: assetBase, signal });
    if (!helper.path) throw new FabricUnavailableError("kvm-pair", helper.reason);
    signal?.throwIfAborted();
    return serialGuest(spawn("python3", [helper.path, ...args]), {
      backend: "kvm-pair", signal, readyText, onConsole, cleanup: async () => {}, stopTimeoutMs: 15000,
    });
  }
  let backend, executable;
  if (process.platform === "darwin" && process.arch === "arm64") {
    backend = "vz";
    const helper = await resolveNative("unkernel-vz", { base: assetBase, signal });
    if (!helper.path) throw new FabricUnavailableError("vz", helper.reason);
    executable = helper.path;
  } else if (process.platform === "linux" && ["arm64", "x64"].includes(process.arch)) {
    backend = "kvm";
    try { await access("/dev/kvm", constants.R_OK | constants.W_OK); } catch (error) {
      throw new FabricUnavailableError("kvm", `cannot access /dev/kvm: ${error.code}`);
    }
    executable = process.arch === "arm64" ? "qemu-system-aarch64" : "qemu-system-x86_64";
  } else throw new FabricUnavailableError("native-linux-image", `unsupported host ${process.platform}-${process.arch}`);
  const directory = await mkdtemp(join(tmpdir(), "unkernel-image-"));
  const cleanup = () => rm(directory, { recursive: true, force: true });
  try {
    const image = { append, cpus, memoryMiB };
    for (const [name, source] of Object.entries({ kernel, initrd, root })) {
      if (source !== undefined) image[name] = await imagePath(source, directory, name, assetBase, signal);
    }
    signal?.throwIfAborted();
    const args = backend === "kvm" ? qemuArguments(process.arch, image)
      : ["boot", "--kernel", image.kernel, ...(image.initrd ? ["--initrd", image.initrd] : []), ...(image.root ? ["--root", image.root] : []),
        "--cpus", String(cpus), "--memory-mib", String(memoryMiB), "--append", append];
    // Ubuntu QEMU 8 has no exit-with-parent option. Check PPID after arming the signal to cover parent exit during exec.
    const child = backend === "kvm"
      ? spawn("setpriv", ["--pdeathsig", "KILL", "--", "sh", "-c", 'test "$PPID" = "$1" || exit 1; shift; exec "$@"',
          "unkernel-kvm", String(process.pid), executable, ...args])
      : spawn(executable, args);
    return serialGuest(child, { backend, readyText, onConsole, signal, cleanup });
  } catch (error) {
    await cleanup();
    throw error;
  }
}
