import { execFile } from "node:child_process";
import { lstat, readFile, readdir, realpath, stat, statfs } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { field } from "@fabric/contract/wire";

// Filesystem magic numbers from linux/magic.h.
const memoryFilesystems = new Map([[0x01021994n, "tmpfs"], [0x858458f6n, "ramfs"], [0x958458f6n, "hugetlbfs"]]);
const blockFilesystems = new Map([[0xef53n, "ext4"], [0x58465342n, "XFS"], [0xf2f52010n, "f2fs"]]);
const overlayFilesystem = 0x794c7630n;
const reservingFilesystems = new Set(["ext4", "XFS"]);
const deepestStack = 8;
const execute = promisify(execFile);

/**
 * Where Linux shows that a path keeps its files. `where` is the resolved path that was checked.
 */
export type DiskBacking = { readonly where: string; readonly filesystem: string } & (
  /** A filesystem that keeps its files on a block device sysfs shows is not memory. */
  | { readonly kind: "disk"; /** Why a file allocated in full there may still lose or lack blocks. */ readonly unreservable?: string }
  | { readonly kind: "memory"; readonly why: string }
  /** Nothing shows the files reach a disk or stay in memory. `why` names the evidence that is missing. */
  | { readonly kind: "unverified"; readonly why: string });

export type DeviceBacking =
  | { kind: "disk"; unreservable?: string }
  | { kind: "memory" | "unverified"; why: string };

/** The destination is in memory, or nothing shows that it is on a disk. */
export class DiskBackingError extends Error {
  readonly backing: Exclude<DiskBacking, { kind: "disk" }>;
  constructor(message: string, backing: Exclude<DiskBacking, { kind: "disk" }>) {
    super(message);
    this.name = "DiskBackingError";
    this.backing = backing;
  }
}

/** Where the evidence is read. Each default is the running kernel's own answer. */
export interface BackingEvidence {
  /** The sysfs root. */
  sys?: string;
  /** The mount table, in the form of /proc/self/mountinfo. */
  mountinfo?: () => Promise<string>;
  /** The filesystem magic number of a real path. */
  filesystemType?: (path: string) => Promise<bigint>;
  /** The live loop backing file's device number and inode, as reported by LOOP_GET_STATUS64. */
  loopIdentity?: (device: string) => Promise<string>;
}

/** The major and minor numbers of a Linux device number, as sysfs writes them. */
export function deviceNumber(dev: bigint) {
  return `${((dev >> 8n) & 0xfffn) | ((dev >> 32n) & ~0xfffn)}:${(dev & 0xffn) | ((dev >> 12n) & ~0xffn)}`;
}

/** The kernel escapes a space, tab, newline, comma and backslash in a mount-table path as octal. */
function unescapeMountField(text: string) {
  return text.replace(/\\(040|011|012|054|134)/g, (_, code: string) => String.fromCharCode(Number.parseInt(code, 8)));
}

/**
 * The overlay mounted at or nearest above `path`: its mount point, the directory of the overlay it shows there, and
 * the writable directory its mount table line names, if any. A later mount on the same point hides an earlier one.
 */
export function overlayMount(mountinfo: string, path: string): { mount: string; root: string; upper: string | undefined } | undefined {
  let nearest: ReturnType<typeof overlayMount>;
  for (const line of mountinfo.split("\n")) {
    const fields = line.split(" ");
    const separator = fields.indexOf("-");
    if (separator < 0 || fields[separator + 1] !== "overlay") continue;
    const mount = unescapeMountField(fields[4]!);
    if (!(path === mount || path.startsWith(mount === "/" ? "/" : `${mount}/`))) continue;
    if (nearest && nearest.mount.length > mount.length) continue;
    // The kernel writes the superoptions as comma-separated options, with a comma inside a path escaped.
    const upperdir = fields.slice(separator + 3).flatMap(options => options.split(",")).find(option => option.startsWith("upperdir="));
    nearest = { mount, root: unescapeMountField(fields[3]!), upper: upperdir === undefined ? undefined : unescapeMountField(upperdir.slice("upperdir=".length)) };
  }
  return nearest;
}

const unreadable = (error: unknown) => String(field(error, "code") ?? field(error, "message"));

/**
 * What sysfs shows of a block device. A RAM disk, zram, and a loop device over a file in memory are memory whatever
 * filesystem they carry. A loop device over a file on disk is a disk whose blocks its backing file may not hold.
 * A device-mapper or RAID device is as good as what it is made of.
 */
export async function blockDeviceBacking(device: string, evidence: BackingEvidence = {}, depth = 0): Promise<DeviceBacking> {
  const sys = evidence.sys ?? "/sys";
  const unknown = (why: string): DeviceBacking => ({ kind: "unverified", why });
  if (depth >= deepestStack) return { kind: "unverified", why: `block device ${device} is stacked too deep to identify` };
  let path;
  try { path = await realpath(join(sys, "dev/block", device)); }
  catch { return { kind: "unverified", why: `block device ${device} is not in ${sys}` }; }
  let disk = path;
  try { await lstat(join(path, "partition")); disk = dirname(path); }
  catch (error) {
    if (field(error, "code") !== "ENOENT") return unknown(`cannot identify the partition for ${device} (${unreadable(error)})`);
  }
  const name = basename(disk);
  if (/^z?ram\d+$/.test(name)) return { kind: "memory", why: `${name} is a memory device` };
  if (/^loop\d+$/.test(name)) {
    const file = (await readFile(join(disk, "loop/backing_file"), "utf8").catch(() => "")).trimEnd();
    if (!file.startsWith("/") || file.endsWith(" (deleted)")) return unknown(`${name} has no live absolute backing file (${file || "unnamed"})`);
    let identity;
    try {
      const info = await stat(file, { bigint: true });
      const loop = (await (evidence.loopIdentity ?? liveLoopIdentity)(name)).trim().replace(/\s+/g, " ");
      if (!info.isFile() || loop !== `${deviceNumber(info.dev)} ${info.ino}`) {
        return unknown(`${name} cannot verify the identity of its backing file ${file}`);
      }
      identity = info;
    } catch (error) {
      return unknown(`${name} cannot verify its backing file ${file} (${unreadable(error)})`);
    }
    const backing = await inspect(file, evidence, depth + 1).catch(unread(file));
    const current = await stat(file, { bigint: true }).catch(() => undefined);
    if (current?.dev !== identity.dev || current.ino !== identity.ino) return unknown(`${name}'s backing file ${file} changed during inspection`);
    if (backing.kind === "disk") return { kind: "disk", unreservable: `${name} is a loop device over ${file}, whose blocks cannot be reserved` };
    return { kind: backing.kind, why: `${name} is a loop device over ${file}: ${backing.why}` };
  }
  let slaves;
  try { slaves = await readdir(join(disk, "slaves")); }
  catch (error) { return unknown(`cannot read the backing devices of ${name} (${unreadable(error)})`); }
  if (slaves.length === 0 && (disk.startsWith(join(sys, "devices/virtual") + "/") || /^(?:dm-|md\d)/.test(name))) {
    return unknown(`${name} is a virtual device without backing devices in sysfs`);
  }
  let stack: DeviceBacking = { kind: "disk" };
  for (const part of slaves) {
    const number = (await readFile(join(disk, "slaves", part, "dev"), "utf8").catch(() => "")).trim();
    const below: DeviceBacking = number ? await blockDeviceBacking(number, evidence, depth + 1)
      : { kind: "unverified", why: `${part} of ${name} has no device number` };
    if (below.kind === "memory") return below;
    if (below.kind === "unverified" || (stack.kind === "disk" && !stack.unreservable)) stack = below;
  }
  return stack;
}

async function liveLoopIdentity(name: string) {
  const { stdout } = await execute("losetup", ["--list", "--noheadings", "--output", "BACK-MAJ:MIN,BACK-INO", `/dev/${name}`], { timeout: 2000 });
  return stdout;
}

const unread = (path: string) => (error: unknown): DiskBacking =>
  ({ where: path, filesystem: "unknown", kind: "unverified", why: `${path} cannot be read here (${unreadable(error)})` });

async function inspect(path: string, evidence: BackingEvidence, depth: number): Promise<DiskBacking> {
  const where = await realpath(path);
  const type = evidence.filesystemType ? await evidence.filesystemType(where) : (await statfs(path, { bigint: true })).type;
  const memory = memoryFilesystems.get(type);
  if (memory) return { where, filesystem: memory, kind: "memory", why: `${where} is on ${memory}` };
  if (type === overlayFilesystem) {
    let overlay;
    try { overlay = overlayMount(await (evidence.mountinfo ?? (() => readFile("/proc/self/mountinfo", "utf8")))(), where); }
    catch (error) {
      return { where, filesystem: "overlay", kind: "unverified", why: `${where} is on an overlay whose mount table cannot be read (${unreadable(error)})` };
    }
    // mountinfo reports the mounter's pathname. An overmount can hide the live upper behind a directory of the same name.
    const upper = overlay?.upper;
    const missing = upper === undefined ? "the mount table does not name its writable directory"
      : `the mount table names ${upper} but does not identify the live writable directory`;
    return { where, filesystem: "overlay", kind: "unverified", why: `${where} is on an overlay and ${missing}` };
  }
  const filesystem = blockFilesystems.get(type);
  if (!filesystem) {
    const named = `type 0x${type.toString(16)}`;
    return { where, filesystem: named, kind: "unverified", why: `${where} is on a filesystem of ${named}, which is not a known disk filesystem` };
  }
  const device = await blockDeviceBacking(deviceNumber((await stat(path, { bigint: true })).dev), evidence, depth);
  if (device.kind !== "disk") return { where, filesystem, kind: device.kind, why: `${where} is on ${device.why}` };
  const unreservable = device.unreservable ?? (reservingFilesystems.has(filesystem) ? undefined : `${filesystem} does not keep a file's allocated blocks for its later writes`);
  return { where, filesystem, kind: "disk", ...(unreservable && { unreservable }) };
}

/**
 * Follow an existing Linux path through links and verified block-device stacks. Overlay mount options cannot
 * establish the live upper directory's identity, so overlay backing is unverified.
 */
export function diskBacking(path: string, evidence: BackingEvidence = {}): Promise<DiskBacking> {
  return inspect(path, evidence, 0);
}

/** Only Linux shows where a filesystem keeps its files. Another platform's filesystem type numbers are not Linux's. */
export function showsDiskBacking(platform: string) {
  return platform === "linux";
}

/**
 * Refuse a destination before anything is written there or reused from there, unless its files are shown to reach a
 * disk. `what` names its contents. A platform that does not show disk backing is not checked.
 */
export async function requireDisk(path: string, what: string, evidence: BackingEvidence = {}) {
  if (!showsDiskBacking(process.platform)) return;
  const backing = await diskBacking(path, evidence);
  if (backing.kind === "disk") return;
  throw new DiskBackingError(`${what} are kept on disk, and ${backing.kind === "memory" ? backing.why : `nothing shows that they would be: ${backing.why}`}. ` +
    "Put FABRIC_HOME on a local disk.", backing);
}
