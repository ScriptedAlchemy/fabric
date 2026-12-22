import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { debuglog, promisify } from "node:util";
import { remoteBase } from "./assets.ts";
import { FabricUnavailableError } from "./errors.ts";
import type { Fs } from "./filesystem.ts";
import { guestObservation } from "./kernel-info.ts";
import { pausableClock } from "./pausable-clock.ts";
import type { PausableClock } from "./pausable-clock.ts";
import { gateFrames, gateRequests, guestConnections } from "./connection-gate.ts";
import { kvmUnavailable, parentBound, qemuArguments, qemuNetworkArguments } from "./linux-image.ts";
import { nativeImageDirectory, nativeJobProtocol } from "./native-image.ts";
import { serveNativeMount } from "./native-mount.ts";
import { defaultWorkDiskDirectory, defaultWorkDiskMiB, openWorkDisks, pinWorkDisk, releaseWorkDisk, workDiskBytesPerInode, workDiskSerial } from "./work-disk.ts";
import type { WorkDisk } from "./work-disk.ts";
import { abortable } from "./abort.ts";
import type { Disk, Hypervisor, LocalImage } from "./linux-image.ts";
import type { GuestEvent, LocalPlacement, RunTiming } from "./run.ts";
import type { Duplex, Readable, Writable } from "node:stream";
import { field, isRecord } from "@fabric/contract/wire";
import { decodeJsonText } from "@fabric/contract";
import { jobInputError, jobInputWriter } from "@fabric/contract/peer";
import type { GuestJob } from "@fabric/contract";
import type { PeerJobWriter } from "@fabric/contract/peer";

type JobBytes = string | Uint8Array;

export interface NativeJobReceipt {
  kernel: string;
  architecture: string;
  userMs: number;
  systemMs: number;
  maxRssKiB: number | undefined;
}

export interface NativeJobOutcome {
  command: string | Uint8Array;
  args: readonly (string | Uint8Array)[];
  backend: "native-vm";
  hypervisor: Hypervisor;
  imageDigest: string;
  bootMs: number | undefined;
  runMs: number;
  exitCode: number | null;
  signal: string | null;
  signalNumber: number | undefined;
  stdout: Buffer;
  stderr: Buffer;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  placement: LocalPlacement;
  /** How long the agent took to mount the job's root and move into it. */
  rootMs: number | undefined;
  /** The guest's online CPUs and MemTotal, read by its agent before the command started. */
  observed: ReturnType<typeof guestObservation>;
  timing: RunTiming;
  receipt: NativeJobReceipt;
}

export type NativeProbe =
  | { available: false; reason: string }
  | { available: true; hypervisor: Hypervisor; executable: string; imageDir: string; kernel: string; imageDigest: string; pageSize: number;
      /** Whether this launcher can attach a network interface for direct jobs. */
      directNetwork: boolean;
      directNetworkReason?: string };

interface ProbeOptions {
  imageDir?: string;
  assetBase?: URL | string;
  signal?: AbortSignal;
  checkoutHints?: boolean;
}

interface PayloadOptions {
  workspaceEdits?: GuestJob["workspaceEdits"];
  workspaceChanges?: readonly string[];
  /** Writes over the job's one read-only /workspace mount land on the VM's work disk, never on the mount. */
  workspaceOverlay?: true;
  env?: Record<string, JobBytes>;
  /** A path in the job's root. */
  cwd?: JobBytes;
  /** A name or number resolved against /etc/passwd of the job's root. */
  user?: string | number;
  input?: JobBytes;
  onStdin?: (writer: PeerJobWriter) => void;
  /**
   * A root image from prepareRoot. The job runs in that filesystem, with HOME from the user's passwd
   * entry, in place of the native image's BusyBox userland. Its writes go to the VM's work disk.
   */
  root?: { image: string };
  /**
   * "direct" gives the guest an IPv4 route and resolver via QEMU user networking or macOS host sockets.
   * "isolated", the default, leaves the guest only its loopback interface.
   */
  network?: "isolated" | "direct";
}

interface Mount {
  host: string;
  guest: string;
  readOnly?: boolean;
}

interface TransportMount {
  tag: string;
  host: string;
  readOnly: boolean;
}

type JobMount = {
  tag: string;
  path: string;
  readOnly: boolean;
} & ({ type: "virtiofs" | "9p" } | { type: "export"; msize: number; immutable?: true });

export interface NativeJobOptions extends ProbeOptions, PayloadOptions {
  cpus?: number;
  memoryMiB?: number;
  timeoutMs?: number;
  /** Time from VM launch to the agent's readiness frame. Defaults to 60 seconds. */
  bootTimeoutMs?: number;
  maxOutputBytes?: number;
  mounts?: readonly Mount[];
  /** An immutable export must be read-only and backed by an unchanging filesystem. */
  exportMounts?: readonly { fs: Fs; guest: string; readOnly?: boolean; immutable?: boolean }[];
  disks?: readonly Disk[];
  /** Not called once the job stops: after its signal aborts, its deadline passes or it fails. Output already read is dropped. */
  onStdout?: (data: Buffer) => unknown;
  onStderr?: (data: Buffer) => unknown;
  onConsole?: (data: Buffer) => void;
  onResidentMemory?: (read: () => GuestMemory | undefined) => void;
  onEvent?: (event: GuestEvent) => void;
}

/** What runNativeJob takes beyond the options that drive a launched VM. */
export interface RunNativeJobOptions extends NativeJobOptions {
  /** A fully allocated private work disk. runNativeJob takes ownership after verifying the file. */
  workDisk?: WorkDisk;
  /** Without `workDisk`, the size of the disk runNativeJob allocates. Defaults to FABRIC_WORK_DISK_MIB, or 8192. */
  workDiskMiB?: number;
  /** Without `workDisk`, the directory on local disk that holds it. Defaults to `work-disks` under the native helper cache. */
  workDiskDir?: string;
}

interface AgentHello {
  kernel: string;
  arch: string;
}

interface AgentResult {
  wallMs: number;
  userMs: number;
  systemMs: number;
  maxRssKiB: number | undefined;
  exitCode: number | undefined;
  signal: string | undefined;
  signalNumber: number | undefined;
}

interface Output {
  chunks: Buffer[];
  size: number;
  truncated: boolean;
  callback: ((data: Buffer) => unknown) | undefined;
  /** The agent sends this stream's next frame after the host takes this one. */
  taking: boolean;
  pending?: Promise<void>;
}
import { resolveNative } from "./native.ts";

const execute = promisify(execFile);
const debugBoot = debuglog("fabric-native");
export { nativeJobProtocol };
/**
 * The descriptor layout unkernel-vz expects: control on 3 and 4, exports from 5, then a direct guest's connection
 * gate. Its probe reports it as
 * nativeJobProtocol, and it changes only when that layout does, not with the agent's protocol.
 */
const vzHelperLayout = 4;
/** The guest path a direct job's agent writes before attaching mounts. */
export const directNetworkResolverPath = "/etc/resolv.conf";
const maxFrame = 1 << 20;
const defaultOutputLimit = 8 << 20;
const architecture = process.arch === "x64" ? "amd64" : process.arch;
const imageArch = architecture === "amd64" ? "x86_64" : architecture;
function helperBase(assetBase?: string | URL) {
  try { return remoteBase(assetBase); }
  catch (error) {
    if (assetBase !== undefined) throw error;
    return pathToFileURL(resolve("dist/node") + "/");
  }
}
const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
function json(data: Buffer | string) {
  const parsed = decodeJsonText(typeof data === "string" ? data : data.toString("utf8"));
  if (!parsed.ok) throw new TypeError(`Invalid native job JSON: ${parsed.error.message}`);
  if (!isRecord(parsed.value)) throw new TypeError("Expected a native job protocol object");
  return parsed.value;
}

function resultFrame(data: Buffer): AgentResult {
  const { wallMs, userMs, systemMs, maxRssKiB, exitCode, signal, signalNumber } = json(data);
  if (typeof wallMs !== "number" || typeof userMs !== "number" || typeof systemMs !== "number" ||
      (maxRssKiB !== undefined && typeof maxRssKiB !== "number") ||
      (exitCode !== undefined && typeof exitCode !== "number") ||
      (signal !== undefined && typeof signal !== "string") ||
      (signalNumber !== undefined && typeof signalNumber !== "number")) throw new TypeError("Invalid native job result");
  return { wallMs, userMs, systemMs, maxRssKiB, exitCode, signal, signalNumber };
}

function startedFrame(data: Buffer) {
  const { pid, rootMs, observed } = json(data);
  if ((pid !== undefined && typeof pid !== "number") || (rootMs !== undefined && typeof rootMs !== "number") || !isRecord(observed) || typeof observed.online !== "string" ||
      typeof observed.present !== "string" || typeof observed.memTotalKiB !== "number") throw new TypeError("Invalid native job start");
  return { pid, rootMs, observed: guestObservation(observed.online, observed.present, observed.memTotalKiB) };
}

export function vzProbeCapabilities(support: Record<string, unknown>): { directNetwork: boolean; directNetworkReason?: string } {
  if (support.nativeJobProtocol !== vzHelperLayout) throw new Error("Unsupported native job helper protocol");
  if (support.hostSockets !== undefined && typeof support.hostSockets !== "boolean") {
    throw new Error("Invalid native job helper probe");
  }
  return support.hostSockets === true ? { directNetwork: true } : {
    directNetwork: false,
    directNetworkReason: "The installed unkernel-vz helper does not support direct networking. Run node scripts/build-native.mjs to rebuild it",
  };
}

export function qemuProbeArguments(arch: string, directNetwork = false) {
  return ["-no-user-config", "-nodefaults", "-display", "none",
    ...qemuNetworkArguments(directNetwork),
    "-accel", "kvm", "-machine", arch === "arm64" ? "virt,gic-version=host" : "q35",
    "-cpu", "host", "-m", "128", "-S", "-qmp", "stdio"];
}

/**
 * Check that QEMU can attach a user-mode NIC without booting a guest. A host whose QEMU lacks
 * slirp/user networking still supports isolated jobs, so the base probe is retried and only
 * direct networking is refused.
 */
export async function probeQemuNetworkSupport(executable: string, arch: string,
  { signal, timeoutMs = 5000 }: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<{ supported: boolean; reason?: string }> {
  const run = async (directNetwork: boolean) => {
    const check = execute(executable, qemuProbeArguments(arch, directNetwork), { ...(signal ? { signal } : {}), timeout: timeoutMs });
    check.child.stdin?.on("error", () => {});
    check.child.stdin?.end('{"execute":"qmp_capabilities"}\n{"execute":"quit"}\n');
    await check;
  };
  try {
    await run(true);
    return { supported: true };
  } catch (error) {
    signal?.throwIfAborted();
    try {
      await run(false);
    } catch (baseError) {
      signal?.throwIfAborted();
      throw baseError;
    }
    return { supported: false, reason: `${executable} cannot attach a limited user-mode NIC: ${String(field(error, "message") ?? error)}` };
  }
}

export async function probeNativeJob({
  imageDir, assetBase, signal, checkoutHints = true,
}: ProbeOptions = {}): Promise<NativeProbe> {
  let executable: string, hypervisor: Hypervisor, action: string | undefined = "Check local virtualization support";
  let directNetwork = false, directNetworkReason: string | undefined;
  const unavailable = (reason: string): NativeProbe => ({ available: false, reason: action ? `${reason}. ${action}` : reason });
  const abortOptions = signal ? { signal } : {};
  try {
    signal?.throwIfAborted();
    if (process.platform === "darwin" && architecture === "arm64") {
      hypervisor = "vz";
      if (Number((await execute("sw_vers", ["-productVersion"], abortOptions)).stdout.split(".")[0]) < 13) {
        return { available: false, reason: "Native command VMs require macOS 13 or later" };
      }
      action = checkoutHints ? "Run node scripts/build-native.mjs to build and sign the helper" : undefined;
      const helper = await resolveNative("unkernel-vz", { base: helperBase(assetBase), signal });
      if (helper.path === undefined) return unavailable(helper.reason);
      executable = helper.path;
      await execute("codesign", ["--verify", executable], { ...abortOptions, timeout: 5000 });
      const support = json((await execute(executable, ["probe"], { ...abortOptions, timeout: 5000 })).stdout);
      if (!support.supported) {
        return { available: false, reason: "Apple Virtualization is unavailable on this host" };
      }
      const capabilities = vzProbeCapabilities(support);
      directNetwork = capabilities.directNetwork;
      directNetworkReason = capabilities.directNetworkReason;
    } else if (process.platform === "linux" && ["arm64", "amd64"].includes(architecture)) {
      hypervisor = "kvm";
      executable = architecture === "arm64" ? "qemu-system-aarch64" : "qemu-system-x86_64";
      const kvm = await kvmUnavailable();
      if (kvm) return { available: false, reason: kvm };
      action = "Install QEMU and util-linux";
      await execute("setpriv", ["--version"], { ...abortOptions, timeout: 5000 });
      const network = await probeQemuNetworkSupport(executable, architecture, { ...(signal ? { signal } : {}) });
      directNetwork = network.supported;
      directNetworkReason = network.reason;
    } else return { available: false, reason: `Unsupported native job host ${process.platform}-${process.arch}` };
    action = checkoutHints ? `Run scripts/build-native-vm-image.sh ${imageArch}` : undefined;
    imageDir = nativeImageDirectory(process.cwd(), imageDir);
    return { available: true, hypervisor, executable, imageDir, directNetwork,
      ...(directNetworkReason !== undefined && { directNetworkReason }), ...await checkNativeImage(imageDir, signal) };
  } catch (error) {
    signal?.throwIfAborted();
    return unavailable(String(field(error, "message")));
  }
}

/** Check an image directory before any VM boots: its manifest, its agent's protocol and its files' digests. */
export async function checkNativeImage(imageDir: string, signal?: AbortSignal) {
  const bytes = await readFile(join(imageDir, "manifest.json"), { signal });
  const manifest = json(bytes);
  if (manifest.format !== 1 || manifest.architecture !== architecture) throw new Error("Unexpected native image manifest format or architecture");
  const kernel = architecture === "arm64" ? "Image" : "bzImage";
  if (manifest.kernel !== kernel || manifest.initramfs !== "initramfs.cpio.gz") throw new Error("Unexpected native image kernel or initramfs");
  if (manifest.agentProtocol !== nativeJobProtocol) {
    throw new Error(`The native image's agent speaks protocol ${String(manifest.agentProtocol)} and this host speaks ${nativeJobProtocol}`);
  }
  const { pageSize } = manifest;
  if (pageSize !== 4096 && pageSize !== 16384 && pageSize !== 65536) {
    throw new Error("Unexpected native image page size; rebuild it with scripts/build-native-vm-image.sh");
  }
  for (const name of [kernel, manifest.initramfs]) {
    const file = await readFile(join(imageDir, name), { signal });
    const entry = field(manifest.files, name);
    if (!isRecord(entry) || file.length !== entry.bytes || sha256(file) !== entry.sha256) {
      throw new Error(`${name} does not match its manifest; a native image's kernel and initramfs must come from one build`);
    }
  }
  return { kernel, imageDigest: sha256(bytes), pageSize };
}

const pendingJobProbes = new Map<string, Promise<NativeProbe>>();

async function probeForJob({ imageDir, signal, ...options }: ProbeOptions) {
  signal?.throwIfAborted();
  const directory = nativeImageDirectory(process.cwd(), imageDir);
  const key = JSON.stringify([directory, options.assetBase?.toString(), options.checkoutHints ?? true]);
  let pending = pendingJobProbes.get(key);
  if (!pending) {
    pending = probeNativeJob({ ...options, imageDir: directory }).finally(() => {
      pendingJobProbes.delete(key);
    });
    pendingJobProbes.set(key, pending);
  }
  return abortable(() => pending, signal);
}

function bytes(value: JobBytes, label: string) {
  if (typeof value !== "string" && !(value instanceof Uint8Array)) throw new TypeError(`${label} must be a string or bytes`);
  const result = Buffer.from(value);
  if (result.includes(0)) throw new TypeError(`${label} contains a NUL byte`);
  return result;
}

const rootSerial = "fabric-root";

export function jobPayload(command: JobBytes, args: readonly JobBytes[], { env = {}, cwd = "/", user, input, onStdin, root, workspaceChanges, workspaceEdits, workspaceOverlay, network }: PayloadOptions = {}, mounts: readonly JobMount[] = [],
  work?: Pick<WorkDisk, "bytes" | "filesystem" | "grows">) {
  const file = bytes(command, "command");
  if (!file.length || !Array.isArray(args)) throw new TypeError("A native job requires a command and an argument array");
  if (network !== undefined && network !== "isolated" && network !== "direct") throw new TypeError("network must be \"isolated\" or \"direct\"");
  if (workspaceOverlay !== undefined && (workspaceOverlay !== true || workspaceChanges || workspaceEdits)) {
    throw new TypeError("workspaceOverlay must be true and excludes workspace changes and edits");
  }
  const path = root ? "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" : "/bin";
  const environment = Object.entries({ PATH: path, ...env }).map(([key, value]) => {
    if (!key || key.includes("=")) throw new TypeError("Invalid environment variable name");
    return Buffer.concat([bytes(key + "=", "environment key"), bytes(value, key)]).toString("base64");
  });
  return Buffer.from(JSON.stringify({
    argv: [file, ...args.map(arg => bytes(arg, "argument"))].map(arg => arg.toString("base64")),
    env: environment, cwd: bytes(cwd, "cwd").toString("base64"), user: user === undefined ? user : String(user), stdin: input !== undefined || onStdin !== undefined, mounts,
    ...(root && { root: { serial: rootSerial } }),
    ...(work && { work: { serial: workDiskSerial, bytes: work.bytes, bytesPerInode: workDiskBytesPerInode, ...work.filesystem, ...(work.grows && { grows: true }) } }),
    ...(workspaceEdits && { workspaceEdits }),
    ...(workspaceChanges && { workspaceChanges }),
    ...(workspaceOverlay && { workspaceOverlay }),
    ...(network === "direct" && { network }),
  }));
}

/** Host memory behind a guest: pages in RAM and pages the host swapped out. */
export interface GuestMemory { readonly residentMiB: number; readonly swappedMiB: number }

export type DirectNetworkMountPath = string | { readonly guest: string } | { readonly at: string };

/**
 * The guest mount path that would cover /etc/resolv.conf in a direct-network job, or undefined.
 * A mount at /etc/resolv.conf or at a parent directory such as /etc or / hides the resolver
 * that the guest agent writes before attaching mounts.
 */
export function directNetworkMountConflict(mounts: readonly DirectNetworkMountPath[]): string | undefined {
  for (const mount of mounts) {
    const guest = typeof mount === "string" ? mount : "guest" in mount ? mount.guest : "at" in mount ? mount.at : undefined;
    if (typeof guest !== "string") continue;
    if (guest === "/" || guest === directNetworkResolverPath || directNetworkResolverPath.startsWith(guest + "/")) return guest;
  }
  return undefined;
}

/** Refuse a direct-network job whose guest mounts would hide its resolver. */
export function validateDirectNetworkMounts(network: "isolated" | "direct" | undefined,
  mounts: readonly DirectNetworkMountPath[]): void {
  if (network !== "direct") return;
  const conflict = directNetworkMountConflict(mounts);
  if (conflict !== undefined) {
    throw new TypeError(`Direct networking cannot mount ${conflict}: it would cover ${directNetworkResolverPath}`);
  }
}

function mountPaths(paths = new Set<string>()) {
  return (guest: string, readOnly: boolean) => {
    if (typeof guest !== "string" || !guest.startsWith("/") || guest.includes("\0") ||
        guest.slice(1).split("/").some(part => !part || part === "." || part === "..") || paths.has(guest)) {
      throw new TypeError(`Invalid or duplicated guest mount path ${guest}`);
    }
    paths.add(guest);
    if (typeof readOnly !== "boolean") throw new TypeError("readOnly must be a boolean");
  };
}

export async function validateMounts(mounts: readonly Mount[]) {
  const checkPath = mountPaths();
  return Promise.all(mounts.map(async ({ host, guest, readOnly = false }, index) => {
    checkPath(guest, readOnly);
    host = resolve(host);
    if (!(await stat(host)).isDirectory()) throw new TypeError(`${host} is not a directory`);
    return { host, path: guest, tag: `fabric${index}`, readOnly };
  }));
}

/** A virtio-blk serial holds at most 20 bytes, and the helper and QEMU take it as an option value. */
export async function validateDisks(disks: readonly Disk[]): Promise<Disk[]> {
  const serials = new Set<string>();
  return Promise.all(disks.map(async ({ host, serial, readOnly, reserved }) => {
    if (typeof serial !== "string" || !/^[A-Za-z0-9_-]{1,20}$/.test(serial) || serials.has(serial)) {
      throw new TypeError(`Invalid or duplicated disk serial ${serial}`);
    }
    serials.add(serial);
    if (typeof readOnly !== "boolean") throw new TypeError("readOnly must be a boolean");
    host = resolve(host);
    if (!(await stat(host)).isFile()) throw new TypeError(`${host} is not a regular file`);
    return { host, serial, readOnly, ...(reserved && { reserved }) };
  }));
}

export function qemuJobArguments(arch: string, image: LocalImage, mounts: readonly TransportMount[] = [], ports: readonly string[] = []) {
  const args = qemuArguments(arch, image, [ports.length + 4, ports.length + 5]);
  args.push("-chardev", "socket,id=control,fd=3", "-device", "virtserialport,chardev=control,name=fabric.control",
    "-object", "rng-random,id=rng,filename=/dev/urandom", "-device", "virtio-rng-pci,rng=rng",
    "-device", "virtio-balloon-pci,free-page-reporting=on");
  for (const { tag, host, readOnly } of mounts) {
    args.push("-fsdev", `local,id=${tag},path=${host.replaceAll(",", ",,")},security_model=none${readOnly ? ",readonly=on" : ""}`,
      "-device", `virtio-9p-pci,fsdev=${tag},mount_tag=${tag}`);
  }
  if (ports.length) args.push("-device", `virtio-serial-pci,id=exports,max_ports=${ports.length + 1}`);
  for (const [index, name] of ports.entries()) {
    args.push("-chardev", `socket,id=${name},fd=${index + 4}`,
      "-device", `virtserialport,bus=exports.0,chardev=${name},name=${name},nr=${index + 1}`);
  }
  return args;
}

export function vzJobArguments(image: LocalImage, mounts: readonly TransportMount[] = [], ports: readonly string[] = []) {
  return ["boot", "--job", "1", "--kernel", image.kernel, ...(image.initrd ? ["--initrd", image.initrd] : []), "--append", image.append,
    "--cpus", String(image.cpus), "--memory-mib", String(image.memoryMiB), "--shares", JSON.stringify(mounts),
    "--disks", JSON.stringify(image.disks ?? []), "--exports", JSON.stringify(ports), ...(image.network === "direct" ? ["--network", "direct", "--gate", String(ports.length + 5)] : [])];
}

export function frame(kind: string, payload: Buffer = Buffer.alloc(0)) {
  if (payload.length > maxFrame) throw new RangeError("Native job frame exceeds 1 MiB");
  const header = Buffer.alloc(5);
  header[0] = kind.charCodeAt(0);
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

export async function* frames(stream: AsyncIterable<unknown>): AsyncGenerator<[kind: string, payload: Buffer]> {
  let pending: Buffer = Buffer.alloc(0);
  for await (const chunk of stream) {
    if (!Buffer.isBuffer(chunk)) throw new TypeError("Native job stream must deliver Buffer chunks");
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    while (pending.length >= 5) {
      const size = pending.readUInt32BE(1);
      if (size > maxFrame) throw new Error("Invalid native job frame length");
      if (pending.length < 5 + size) break;
      yield [String.fromCharCode(pending.readUInt8(0)), pending.subarray(5, 5 + size)];
      pending = pending.subarray(5 + size);
    }
  }
  if (pending.length) throw new Error("Incomplete native job frame");
}

const sendFrame = (stream: Writable, data: Buffer) => new Promise<void>((resolve, reject) => {
  stream.write(data, error => error ? reject(error) : resolve());
});

function nativeStdin(stream: Writable) {
  const lifetime = new AbortController();
  const pending = new Map<number, PromiseWithResolvers<void>>();
  let sent = 0, acknowledged = 0;
  function close() {
    lifetime.abort();
    for (const reply of pending.values()) reply.reject(jobInputError("JobStdinClosed"));
    pending.clear();
  }
  const writer = jobInputWriter(lifetime.signal, 32 * 1024, 32, async input => {
    const data = "data" in input ? input.data : undefined;
    const size = data?.length ?? 0;
    const packet = Buffer.allocUnsafe(9 + size);
    packet[0] = (data ? "I" : "E").charCodeAt(0);
    packet.writeUInt32BE(4 + size, 1);
    packet.writeUInt32BE(input.sequence, 5);
    if (data) packet.set(data, 9);
    sent = input.sequence;
    const reply = Promise.withResolvers<void>();
    pending.set(sent, reply);
    try { await Promise.all([sendFrame(stream, packet), reply.promise]); }
    finally { pending.delete(input.sequence); }
  });
  return {
    writer, close,
    acknowledge(data: Buffer) {
      if (data.length !== 5 || data.readUInt32BE(0) !== acknowledged + 1 || acknowledged >= sent ||
          (data[4] !== 0 && data[4] !== 1)) throw new Error("Invalid native stdin acknowledgement");
      const reply = pending.get(++acknowledged);
      if (data[4]) reply?.resolve();
      else close();
    },
  };
}

function jobLimits({ cpus = 1, memoryMiB = 768, timeoutMs = 60000, bootTimeoutMs = 60_000, maxOutputBytes = defaultOutputLimit }: NativeJobOptions) {
  if (![cpus, memoryMiB, timeoutMs, bootTimeoutMs].every(n => Number.isSafeInteger(n) && n > 0) ||
      !Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 0) throw new RangeError("Invalid native job resource limit");
  return { cpus, memoryMiB, timeoutMs, bootTimeoutMs, maxOutputBytes };
}

const emitter = (onEvent: NativeJobOptions["onEvent"]) => (type: string, fields: Record<string, unknown> = {}) => {
  try { onEvent?.({ type, ...fields }); } catch {}
};

/**
 * Run one command in a local Linux VM. Output callbacks receive Buffer chunks and
 * collection keeps at most maxOutputBytes per stream (8 MiB by default). Everything the command writes
 * outside its mounts and /dev/shm goes to a preallocated disk of its own, which is gone when the VM exits.
 */
export async function runNativeJob(command: JobBytes, args: readonly JobBytes[] = [], { workDisk, workDiskMiB, workDiskDir, ...options }: RunNativeJobOptions = {}): Promise<NativeJobOutcome> {
  let work: WorkDisk | undefined;
  let pinned: Awaited<ReturnType<typeof pinWorkDisk>> | undefined;
  try {
    return await launchNativeJob(command, args, options, async signal => {
      const disk = workDisk ?? (work = await (await openWorkDisks(workDiskDir ?? defaultWorkDiskDirectory()))
        .allocate(workDiskMiB ?? defaultWorkDiskMiB(), signal));
      pinned = await pinWorkDisk(disk);
      work = disk;
      return { disk, ...pinned };
    });
  } finally {
    try { if (pinned) await pinned.file.close(); }
    finally { if (work) await releaseWorkDisk(work); }
  }
}

async function launchNativeJob(command: JobBytes, args: readonly JobBytes[], options: NativeJobOptions,
  workDisk: (signal: AbortSignal) => Promise<{ disk: WorkDisk } & Awaited<ReturnType<typeof pinWorkDisk>>>): Promise<NativeJobOutcome> {
  const { cpus, memoryMiB } = jobLimits(options);
  const { signal, input, onStdin } = options;
  if (input !== undefined && typeof input !== "string" && !(input instanceof Uint8Array)) throw new TypeError("input must be a string or bytes");
  if (input !== undefined && onStdin) throw new TypeError("Choose one-shot or streaming stdin");
  signal?.throwIfAborted();
  validateDirectNetworkMounts(options.network, [...(options.mounts ?? []), ...(options.exportMounts ?? [])]);
  const mounts = await validateMounts(options.mounts ?? []);
  const checkMountPath = mountPaths(new Set(mounts.map(({ path }) => path)));
  const exports = (options.exportMounts ?? []).map(({ fs, guest, readOnly = false, immutable }, index) => {
    checkMountPath(guest, readOnly);
    if (immutable && !readOnly) throw new TypeError("Immutable exports are read-only");
    return { fs, path: guest, tag: `fabric.export${index}`, readOnly, ...(immutable && { immutable: true as const }) };
  });
  const ports = exports.map(({ tag }) => tag);
  const lower = [...mounts, ...exports];
  if (options.workspaceOverlay && (lower.length !== 1 || lower[0]!.path !== "/workspace" || !lower[0]!.readOnly || "immutable" in lower[0]!)) {
    throw new TypeError("A workspace overlay needs exactly one live read-only mount at /workspace");
  }
  const attached = await validateDisks([
    ...(options.root ? [{ host: options.root.image, serial: rootSerial, readOnly: true }] : []), ...options.disks ?? []]);
  jobPayload(command, args, options);
  const probe = await probeForJob(options);
  if (!probe.available) throw new FabricUnavailableError("native-vm", probe.reason);
  if (options.network === "direct" && !probe.directNetwork) {
    throw new FabricUnavailableError("native-vm",
      probe.directNetworkReason ?? `The ${probe.hypervisor} launcher does not support direct networking`);
  }
  const { executable, hypervisor, imageDir, kernel, imageDigest } = probe;
  const vz = hypervisor === "vz";
  if (attached.some(({ serial }) => serial === workDiskSerial)) throw new TypeError(`Invalid or duplicated disk serial ${workDiskSerial}`);
  const { disk: work, file, path, space } = await workDisk(signal ?? new AbortController().signal);
  const disks = [...attached, { host: vz ? path : "/dev/fdset/1", serial: workDiskSerial, readOnly: false, reserved: true, ...(work.grows && { grows: true }) }];
  // VZ resets the auxiliary serial stream when a 9p frame reaches 64 KiB.
  const msize = vz ? (64 << 10) - 1 : 1 << 20;
  const image = { kernel: join(imageDir, kernel), initrd: join(imageDir, "initramfs.cpio.gz"),
    // On x86-64, skipping the PS/2 controller probe and PCI buses past 0 saves about 250 ms of KVM boot.
    append: process.arch === "x64" ? "console=hvc0 panic=1 i8042.noaux i8042.nokbd pci=lastbus=0" : "console=hvc0 panic=1",
    cpus, memoryMiB, disks, ...(options.network === "direct" && { network: "direct" as const }) };
  const payload = jobPayload(command, args, options, [
    ...mounts.map(({ tag, path, readOnly }) => ({ tag, path, readOnly, type: vz ? "virtiofs" as const : "9p" as const })),
    ...exports.map(({ tag, path, readOnly, immutable }) => ({
      tag, path, readOnly, type: "export" as const, msize, ...(immutable && { immutable }),
    })),
  ], work);
  if (payload.length > maxFrame) throw new RangeError("Native job frame exceeds 1 MiB");
  const stdio: ("pipe" | number)[] = Array<"pipe">((vz ? 5 : 4) + exports.length).fill("pipe");
  const gateFd = stdio.length;
  if (image.network === "direct") stdio.push(...vz ? ["pipe" as const] : ["pipe" as const, "pipe" as const]);
  const guardFd = stdio.length;
  if (space) stdio.push("pipe");
  const vmArgs = vz
    ? vzJobArguments(image, mounts, ports)
    : parentBound("fabric-kvm", executable, ["-add-fd", `fd=${stdio.length},set=1`, ...qemuJobArguments(process.arch, image, mounts, ports),
      ...(space ? ["-chardev", `socket,id=guard,fd=${guardFd}`, "-mon", "chardev=guard,mode=control"] : [])]);
  if (!vz) stdio.push(file.fd);
  signal?.throwIfAborted();
  emitter(options.onEvent)("boot", { cpus, memoryMiB });
  const start = performance.now();
  // A caller's Go debugging flags must not switch the Mac helper away from system DNS.
  const child = spawn(vz ? executable : "setpriv", vmArgs, { stdio,
    ...(vz && image.network === "direct" && { env: { ...process.env, GODEBUG: "netdns=cgo" } }),
  });
  if (image.network === "direct") {
    const [out, back] = child.stdio.slice(gateFd) as Duplex[];
    if (vz) gateRequests(out!, guestConnections());
    else gateFrames(out!, back!, guestConnections());
  }
  const shortOfDisk = new AbortController();
  const clock = pausableClock();
  const unwatch = space?.watch(file.fd, child.stdio[guardFd] as Duplex, {
    paused(paused) {
      if (paused) clock.pause();
      else clock.resume();
      emitter(options.onEvent)(paused ? "paused" : "resumed");
    },
    end: reason => shortOfDisk.abort(reason),
  });
  if (!vz && child.pid) {
    // When the host runs out of memory the kernel ends a guest before the provider or anything else on the host.
    try { writeFileSync(`/proc/${child.pid}/oom_score_adj`, "1000"); }
    catch { /* The VM has already exited. */ }
    options.onResidentMemory?.(() => {
      if (child.exitCode !== null || child.signalCode !== null) return undefined;
      try {
        const status = readFileSync(`/proc/${child.pid}/status`, "utf8");
        const mib = (field: string) => Math.floor(Number(new RegExp(`^${field}:\\s+(\\d+) kB$`, "m").exec(status)?.[1]) / 1024);
        const residentMiB = mib("RssAnon"), swappedMiB = mib("VmSwap");
        return residentMiB > 0 && swappedMiB >= 0 ? { residentMiB, swappedMiB } : undefined;
      } catch {
        return undefined;
      }
    });
  }
  try {
    return await driveNativeJob(child as NativeVmProcess, { command, args, payload, hypervisor, imageDigest, exports, start, clock }, { ...options,
      signal: AbortSignal.any([shortOfDisk.signal, ...(signal ? [signal] : [])]),
      onEvent(event) {
        if (!vz && event.type === "booted") void releaseWorkDisk(work);
        options.onEvent?.(event);
      } });
  } finally {
    unwatch?.();
  }
}

/** The launched VM: console on stdout, launcher diagnostics on stderr, the control port from descriptor 3 and the exports after it. */
export interface NativeVmProcess {
  readonly pid?: number | undefined;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  readonly stdout: Readable;
  readonly stderr: Readable;
  readonly stdio: readonly unknown[];
  kill(signal: NodeJS.Signals): boolean;
  once(event: "spawn" | "close", listener: () => void): unknown;
  /** Every refused kill emits this, so the listener must outlive the first one. */
  on(event: "error", listener: (error: Error) => void): unknown;
}

export interface NativeVmJob {
  command: JobBytes;
  args: readonly JobBytes[];
  /** The J frame's JSON. */
  payload: Buffer;
  hypervisor: Hypervisor;
  imageDigest: string;
  exports: readonly { fs: Fs; path: string; readOnly: boolean }[];
  /** performance.now() when the VM was launched. */
  start: number;
  /** Stands still while the host has the guest paused. */
  clock?: PausableClock;
}

/** Drive a launched VM's agent through one job. runNativeJob launches the VM; tests pass a simulated one. */
export async function driveNativeJob(child: NativeVmProcess, job: NativeVmJob, options: NativeJobOptions = {}): Promise<NativeJobOutcome> {
  const { cpus, memoryMiB, timeoutMs, bootTimeoutMs, maxOutputBytes } = jobLimits(options);
  const { signal, input, onStdin, onStdout, onStderr, onConsole } = options;
  const { command, args, payload, hypervisor, imageDigest, exports, start, clock = pausableClock() } = job;
  const vz = hypervisor === "vz";
  const emit = emitter(options.onEvent);
  const exportFd = vz ? 5 : 4;
  let bootStage = "starting VM process";
  const bootProgress = (phase: string) => {
    bootStage = phase;
    debugBoot("vm=%s +%dms %s", child.pid, Math.round(performance.now() - start), phase);
  };
  child.once("spawn", () => bootProgress(`${hypervisor} process spawned`));
  child.stdout.once("data", () => bootProgress("first console bytes"));
  let tail = Buffer.alloc(0), launcherTail = Buffer.alloc(0), sending = false;
  let bootMs: number | undefined, hello: AgentHello | undefined, report: AgentResult | undefined;
  let started: ReturnType<typeof startedFrame> | undefined;
  let failure: unknown, clearRunTimer: (() => void) | undefined;
  const stopping = new AbortController();
  // A kill the host refuses arrives as an error event on the child, not as a throw, and a VM that cannot be killed
  // never closes. Record the refusal, stop waiting for a close that cannot come, and let teardown finish.
  const unkillable = Promise.withResolvers<void>();
  // Set once the control pipe exists. Destroying it ends the frame loop even when the VM has gone silent.
  let control: Duplex | undefined;
  const stop = (error?: unknown) => {
    failure ??= error;
    stopping.abort(error);
    control?.destroy();
    child.kill("SIGKILL");
  };
  const abort = () => stop(signal?.reason);
  const clearBootTimer = clock.timeout(() => {
    const error = new Error(`Native VM timed out waiting for readiness. Last host step: ${bootStage}`);
    bootProgress("readiness timed out");
    stop(error);
  }, bootTimeoutMs);
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
  // Every refusal must be observed: a single once() listener is consumed by the first one, and the next would reach
  // the process as an uncaught exception from an abort listener or from this job's own cleanup.
  child.on("error", error => {
    failure ??= error;
    stopping.abort(error);
    unkillable.resolve();
  });
  child.stdout.on("data", (data: Buffer) => {
    tail = Buffer.concat([tail, data]).subarray(-8192);
    if (tail.includes("Kernel panic - not syncing:")) stop(new Error("Native VM kernel panicked"));
    try { onConsole?.(Buffer.from(data)); } catch (error) { stop(error); }
  });
  child.stderr.on("data", (data: Buffer) => {
    launcherTail = Buffer.concat([launcherTail, data]).subarray(-8192);
    if (debugBoot.enabled) debugBoot("vm=%s +%dms %s", child.pid, Math.round(performance.now() - start), data.toString().trimEnd());
  });
  // stdio is configured with pipes for the control FD and, on VZ, for its separate response FD.
  const writer = child.stdio[3] as Duplex;
  const reader = vz ? child.stdio[4] as Duplex : writer;
  control = reader;
  const stdin = onStdin || input !== undefined ? nativeStdin(writer) : undefined;
  writer.on("error", error => { if (!sending) stop(error); });
  // A write that fails once the agent has reported or the VM has gone does not fail the job.
  const post = (kind: string, data?: Buffer) => void sendFrame(writer, frame(kind, data)).catch(error => {
    if (!report && child.exitCode === null && child.signalCode === null) stop(error);
  });
  const closeMounts = exports.map(({ fs, path, readOnly }, index) =>
    serveNativeMount(child.stdio[exportFd + index] as Duplex, fs, readOnly,
      debugBoot.enabled ? message => debugBoot("vm=%s mount=%s %s", child.pid, path, message) : undefined));
  const output: Record<"1" | "2", Output> = { "1": { chunks: [], size: 0, truncated: false, callback: onStdout, taking: false },
    "2": { chunks: [], size: 0, truncated: false, callback: onStderr, taking: false } };
  let stopStarted;
  try {
    for await (const [kind, data] of frames(reader)) {
      // A stop can come between two frames of one read. Nothing after it reaches a callback.
      if (stopping.signal.aborted) break;
      if (kind === "H" && !hello) {
        bootProgress("agent hello received");
        const readiness = json(data);
        if (readiness.protocol !== nativeJobProtocol) throw new Error("Unsupported native job protocol");
        if (typeof readiness.kernel !== "string" || typeof readiness.arch !== "string") throw new TypeError("Invalid native job readiness");
        hello = { kernel: readiness.kernel, arch: readiness.arch };
        bootMs = performance.now() - start;
        bootProgress("readiness frame accepted");
        clearBootTimer();
        clearRunTimer = clock.timeout(() => stop(Object.assign(new Error("Native VM command timed out"), { name: "TimeoutError" })), timeoutMs);
        emit("booted", { bootMs });
        emit("exec", { command, args });
        sending = true;
        post("J", payload);
      } else if (!hello) throw new Error("Expected native VM readiness frame");
      else if (kind === "S") {
        emit("started", started = startedFrame(data));
        if (onStdin && stdin) onStdin(stdin.writer);
        // A command may read only part of one-shot input and exit; the rest is refused and dropped.
        else if (stdin && input !== undefined) void stdin.writer.write(Buffer.from(input)).then(() => stdin.writer.end()).catch(() => {});
      } else if (kind === "A" && stdin) stdin.acknowledge(data);
      else if (kind === "F") {
        const error = json(data);
        throw Object.assign(new Error(`${error.stage}: ${error.message}`), { code: error.code, stage: error.stage });
      } else if (kind === "X") {
        report = resultFrame(data);
        break;
      } else if (kind === "1" || kind === "2") {
        const stream = output[kind];
        if (stream.taking) throw new Error(`Native VM sent stream ${kind} output before the host took its last frame`);
        const take = Math.min(data.length, maxOutputBytes - stream.size);
        if (take) stream.chunks.push(Buffer.from(data.subarray(0, take)));
        stream.size += take;
        stream.truncated ||= take < data.length;
        // The reader goes on while a callback runs, so a callback can wait for its own stdin acknowledgement.
        stream.taking = true;
        const took = () => {
          stream.taking = false;
          if (!stopping.signal.aborted && !report) post("O", Buffer.from(kind));
        };
        if (stream.callback) {
          stream.pending = Promise.resolve(stream.callback(Buffer.from(data))).then(took);
          void stream.pending.catch(stop);
        }
        else took();
      } else throw new Error(`Unexpected native VM frame ${kind}`);
    }
    if (report) {
      // A command that did not start can report X before its diagnostic is acknowledged.
      // No stdin acknowledgements can follow X; release callbacks waiting on their own writes.
      stdin?.close();
      await abortable(() => Promise.all([output["1"].pending, output["2"].pending]), stopping.signal);
    }
  } catch (error) {
    failure ??= error;
  } finally {
    clearBootTimer();
    clearRunTimer?.();
    stopStarted = performance.now();
    stdin?.close();
    emit("stop");
    stop();
    await Promise.race([closed, unkillable.promise]);
    for (const unmounted of await Promise.allSettled(closeMounts.map(close => close()))) {
      if (unmounted.status === "rejected") failure ??= unmounted.reason;
    }
    signal?.removeEventListener("abort", abort);
  }
  signal?.throwIfAborted();
  if (failure || !report || !hello || !started) {
    const error = failure instanceof Error ? failure :
      new Error(failure === undefined ? "Native VM exited before reporting a command result" : String(failure));
    const consoleTail = tail.toString();
    if (field(error, "stage") === undefined) {
      if (launcherTail.length) error.message += "\nVM launcher tail:\n" + launcherTail.toString();
      if (consoleTail) error.message += "\nVM console tail:\n" + consoleTail;
    }
    throw Object.assign(error, { consoleTail });
  }
  const now = performance.now();
  return { command, args, backend: "native-vm", hypervisor, imageDigest, bootMs, runMs: report.wallMs,
    exitCode: report.exitCode ?? null, signal: report.signal ?? null, signalNumber: report.signalNumber,
    stdout: Buffer.concat(output["1"].chunks), stderr: Buffer.concat(output["2"].chunks),
    stdoutTruncated: output["1"].truncated, stderrTruncated: output["2"].truncated,
    placement: { mode: "local", memoryMiB,
      hosts: [{ name: hostname(), role: "local", cpus: [0, cpus - 1] }], guest: { requestedCpus: cpus, memoryMiB } },
    rootMs: started.rootMs, observed: started.observed,
    timing: { bootMs, execMs: report.wallMs, stopMs: now - stopStarted, totalMs: now - start },
    receipt: { kernel: hello.kernel, architecture: hello.arch, userMs: report.userMs,
      systemMs: report.systemMs, maxRssKiB: report.maxRssKiB } };
}
