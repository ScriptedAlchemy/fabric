import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { constants, createWriteStream } from "node:fs";
import { access, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { remoteBase } from "./assets.ts";
import { requireDisk } from "./disk-backing.ts";
import { FabricUnavailableError } from "./errors.ts";
import { cacheDirectory, resolveNative } from "./native.ts";
import { field } from "@fabric/contract/wire";
import type { NativeVmBackend } from "@fabric/contract";

export type Hypervisor = NativeVmBackend["hypervisor"];

/** Why this user cannot use KVM, or undefined when it can. `device` is replaceable for tests. */
export async function kvmUnavailable(device = "/dev/kvm"): Promise<string | undefined> {
  try {
    await access(device, constants.R_OK | constants.W_OK);
    return undefined;
  } catch (error) {
    const code = field(error, "code");
    if (code === "ENOENT") return "This host has no /dev/kvm. Enable virtualization in the firmware and load the kvm kernel module";
    if (code === "EACCES" || code === "EPERM") {
      return "/dev/kvm exists but this user cannot open it. Run `sudo usermod -aG kvm $USER`, then log out and log in again";
    }
    return `cannot access /dev/kvm: ${String(code)}`;
  }
}

type ImageSource = string | URL | Uint8Array | ArrayBuffer;

export interface LinuxImageOptions {
  kernel: ImageSource;
  initrd?: ImageSource;
  root?: ImageSource;
  assetBase?: string | URL;
  cpus?: number;
  memoryMiB?: number;
  append?: string;
  signal?: AbortSignal;
  readyText?: string;
  onConsole?: (chunk: Buffer) => void;
}

// One raw image file attached as a virtio-blk device. A guest finds it by the serial under /sys/block.
export interface Disk {
  host: string;
  serial: string;
  readOnly: boolean;
  /** Disable discard and write-zeroes on this disk in QEMU. */
  reserved?: boolean;
  /** The reserved disk takes host blocks as the guest writes and frees them as it discards. */
  grows?: boolean;
}

export interface LocalImage {
  kernel: string;
  initrd?: string;
  disks?: readonly Disk[];
  append: string;
  cpus: number;
  memoryMiB: number;
  /** Isolated jobs have no NIC. Each direct launcher configures its own private link. */
  network?: "direct";
}

interface SerialOptions {
  backend: Hypervisor;
  signal?: AbortSignal | undefined;
  readyText?: string | undefined;
  onConsole?: ((chunk: Buffer) => void) | undefined;
  cleanup(): Promise<void>;
  stopTimeoutMs?: number;
}

interface ImageExit {
  backend: Hypervisor;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
}

function imageStaging() {
  let directory: Promise<string> | undefined;
  return {
    directory: () => directory ??= (async () => {
      const parent = join(cacheDirectory(), "images");
      await mkdir(parent, { recursive: true, mode: 0o700 });
      await requireDisk(parent, "Kernel and root images");
      return mkdtemp(join(parent, "image-"));
    })(),
    async remove() {
      const made = await directory?.catch(() => undefined);
      if (made) await rm(made, { recursive: true, force: true });
    },
  };
}

async function imagePath(source: ImageSource, staging: () => Promise<string>, name: string, base?: string | URL, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (source instanceof Uint8Array || source instanceof ArrayBuffer) {
    const path = join(await staging(), name);
    await writeFile(path, source instanceof ArrayBuffer ? new Uint8Array(source) : source, { mode: 0o600, signal });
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
  const path = join(await staging(), name);
  const response = await fetch(url, { signal: signal ?? null });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`Could not fetch ${name}: HTTP ${response.status}`);
  }
  await pipeline(response.body, createWriteStream(path, { flags: "wx", mode: 0o600 }), signal === undefined ? {} : { signal });
  return path;
}

/**
 * Fabric boots a kernel directly. Minimal QEMU installations may omit the network boot ROM.
 * Everything the guest sends leaves through the first `gate` descriptor and reaches the host's sockets only once
 * Fabric returns it on the second. Without descriptors, as in a probe, nothing the guest sends goes anywhere.
 */
export function qemuNetworkArguments(direct: boolean, gate?: readonly [out: number, back: number]) {
  if (!direct) return ["-nic", "none"];
  const channel = (id: string, fd?: number) => ["-chardev", fd === undefined ? `null,id=${id}` : `socket,id=${id},fd=${fd}`];
  return ["-nic", "user,id=net,model=virtio-net-pci", "-global", "virtio-net-pci.romfile=",
    ...channel("gate-out", gate?.[0]), ...channel("gate-in", gate?.[1]),
    // QEMU runs these last to first. In the other order each returned frame would go out through the gate again.
    "-object", "filter-redirector,id=gate-in,netdev=net,queue=rx,indev=gate-in",
    "-object", "filter-redirector,id=gate-out,netdev=net,queue=rx,outdev=gate-out"];
}

export function qemuArguments(arch: string, image: LocalImage, gate?: readonly [out: number, back: number]) {
  const { kernel, initrd, disks = [], cpus, memoryMiB, network } = image;
  const args = ["-no-user-config", "-nodefaults", "-display", "none",
    ...qemuNetworkArguments(network === "direct", gate), "-monitor", "none",
    "-accel", "kvm", "-machine", arch === "arm64" ? "virt,gic-version=host" : "q35",
    "-cpu", "host", "-smp", String(cpus), "-m", String(memoryMiB), "-no-reboot",
    "-chardev", "stdio,id=console,signal=off", "-device", "virtio-serial-pci", "-device", "virtconsole,chardev=console",
    "-kernel", kernel, "-append", image.network === "direct" ? `${image.append} ip=dhcp` : image.append];
  if (initrd) args.push("-initrd", initrd);
  for (const [index, { host, serial, readOnly, reserved, grows }] of disks.entries()) {
    // The work disk goes with its VM, so nothing the guest syncs there has to reach the host's disk.
    const cache = reserved && { cache: { "no-flush": true } };
    const holes = grows && { discard: "unmap" };
    args.push("-blockdev", JSON.stringify({ driver: "raw", "node-name": `disk${index}`, "read-only": readOnly, ...cache,
      file: { driver: "file", filename: host, "read-only": readOnly, ...cache, ...holes }, ...holes }),
      // A discard or a zeroing request can punch a hole in the host's file. Without them the guest writes zeros.
      // A growing disk wants the holes. When the host has no block left, QEMU pauses the guest instead of failing its write.
      // QEMU would merge the requests the guest keeps at 1 MiB (limitRequests in the agent) into writes of many MiB.
      "-device", `virtio-blk-pci,drive=disk${index},serial=${serial}${reserved
        ? `${grows ? ",werror=enospc" : ",discard=off,write-zeroes=off"},request-merging=off` : ""}`);
  }
  return args;
}

/**
 * setpriv arguments that run `executable` and kill it when this process exits. Ubuntu QEMU 8 has no
 * exit-with-parent option. The PPID check after arming the signal covers a parent that exits during exec.
 */
export function parentBound(name: string, executable: string, args: readonly string[]) {
  return ["--pdeathsig", "KILL", "--", "sh", "-c", 'test "$PPID" = "$1" || exit 1; shift; exec "$@"',
    name, String(process.pid), executable, ...args];
}

export function serialGuest(child: ChildProcessWithoutNullStreams, { backend, signal, readyText, onConsole, cleanup, stopTimeoutMs = 2000 }: SerialOptions) {
  const ready = Promise.withResolvers<void>();
  ready.promise.catch(() => {});
  let marker = readyText ? Buffer.from(readyText) : undefined;
  let tail = Buffer.alloc(0), stderr = "", stopping = false;
  let failure: unknown, killTimer: ReturnType<typeof setTimeout> | undefined;
  // A VM the host cannot kill never closes. Its caller must still be able to clean up what it staged.
  const unkillable = Promise.withResolvers<ImageExit>();
  unkillable.promise.catch(() => {});
  const stop = () => {
    if (stopping || child.exitCode !== null || child.signalCode !== null) return;
    stopping = true;
    child.kill("SIGTERM");
    killTimer = setTimeout(() => child.kill("SIGKILL"), stopTimeoutMs);
    killTimer.unref();
  };
  const fail = (error: unknown) => {
    failure ??= error;
    ready.reject(error);
    stop();
  };
  const abort = () => fail(signal?.reason);
  signal?.addEventListener("abort", abort, { once: true });
  // A refused kill emits this, and the escalation can emit it a second time, so the listener must outlive the first.
  // Without that, the second refusal reaches the process as an uncaught exception from a timer.
  child.on("error", error => {
    const refused = field(error, "code") === "EPERM";
    if (refused) unkillable.resolve({ backend, exitCode: null, signal: null });
    fail(error);
  });
  // A serial write racing guest shutdown reports EPIPE through its write callback and this event.
  child.stdin.on("error", () => {});
  child.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-8192); });
  child.stdout.on("data", (chunk: Buffer) => {
    if (marker) {
      const data = Buffer.concat([tail, chunk]);
      if (data.includes(marker)) { marker = undefined; ready.resolve(); }
      else tail = Buffer.from(data.subarray(Math.max(0, data.length - marker.length + 1)));
    }
    try { onConsole?.(chunk); } catch (error) { fail(error); }
  });
  child.once("spawn", () => { if (!marker) ready.resolve(); });
  const exited = new Promise<ImageExit>((resolve, reject) => {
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
  return { backend, ready: ready.promise, exited, write(input: string | Uint8Array) {
    if (stopping || !child.stdin.writable) return Promise.reject(new Error("The VM console is closed"));
    return new Promise<void>((resolve, reject) => child.stdin.write(input, error => error ? reject(error) : resolve()));
  }, async stop() {
    stop();
    // Either the VM closed, which runs cleanup, or the host refused to kill it, and cleanup runs here instead.
    const refused = await Promise.race([exited.then(() => undefined, () => undefined), unkillable.promise]);
    if (!refused) return;
    clearTimeout(killTimer);
    signal?.removeEventListener("abort", abort);
    await cleanup();
    throw failure ?? new Error(`${backend} could not be stopped: the host refused to signal it`);
  } };
}

export function runLinuxImage(options: LinuxImageOptions): Promise<ReturnType<typeof serialGuest>>;
export async function runLinuxImage(options: Partial<LinuxImageOptions> = {}) {
  const { kernel, initrd, root, assetBase, cpus = 1, memoryMiB = 768, append = "console=hvc0", signal,
    readyText, onConsole, ...other } = options;
  if (Object.keys(other).length) throw new TypeError(`runLinuxImage: unsupported options: ${Object.keys(other).join(", ")}`);
  if (!kernel) throw new TypeError("runLinuxImage needs a native Linux kernel image");
  if (![cpus, memoryMiB].every(n => Number.isSafeInteger(n) && n > 0)) throw new RangeError("cpus and memoryMiB must be positive integers");
  if (typeof append !== "string" || append.includes("\0")) throw new TypeError("Invalid kernel command line");
  if (readyText !== undefined && (typeof readyText !== "string" || !readyText)) throw new TypeError("readyText must be a nonempty string");
  if (onConsole !== undefined && typeof onConsole !== "function") throw new TypeError("onConsole must be a function");
  signal?.throwIfAborted();
  let backend: Hypervisor, executable: string;
  if (process.platform === "darwin" && process.arch === "arm64") {
    backend = "vz";
    const helper = await resolveNative("unkernel-vz", { base: assetBase, signal });
    if (helper.path === undefined) throw new FabricUnavailableError("vz", helper.reason);
    executable = helper.path;
  } else if (process.platform === "linux" && ["arm64", "x64"].includes(process.arch)) {
    backend = "kvm";
    const kvm = await kvmUnavailable();
    if (kvm) throw new FabricUnavailableError("kvm", kvm);
    executable = process.arch === "arm64" ? "qemu-system-aarch64" : "qemu-system-x86_64";
  } else throw new FabricUnavailableError("native-linux-image", `unsupported host ${process.platform}-${process.arch}`);
  const staging = imageStaging();
  const cleanup = () => staging.remove();
  try {
    const image: LocalImage = { append, cpus, memoryMiB,
      kernel: await imagePath(kernel, staging.directory, "kernel", assetBase, signal) };
    if (initrd !== undefined) image.initrd = await imagePath(initrd, staging.directory, "initrd", assetBase, signal);
    if (root !== undefined) image.disks = [{ host: await imagePath(root, staging.directory, "root", assetBase, signal), serial: "root", readOnly: true }];
    signal?.throwIfAborted();
    const args = backend === "kvm" ? qemuArguments(process.arch, image)
      : ["boot", "--kernel", image.kernel, ...(image.initrd ? ["--initrd", image.initrd] : []), ...(image.disks ? ["--disks", JSON.stringify(image.disks)] : []),
        "--cpus", String(cpus), "--memory-mib", String(memoryMiB), "--append", append];
    const child = backend === "kvm" ? spawn("setpriv", parentBound("unkernel-kvm", executable, args)) : spawn(executable, args);
    return serialGuest(child, { backend, readyText, onConsole, signal, cleanup });
  } catch (error) {
    await cleanup();
    throw error;
  }
}
