import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, lstatSync, statfsSync, unlinkSync } from "node:fs";
import type { BigIntStats } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rm, statfs } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { field } from "@fabric/contract/wire";
import { abortable } from "./abort.ts";
import { growingSpace } from "./disk-guard.ts";
import { diskBacking, showsDiskBacking } from "./disk-backing.ts";
import { cacheDirectory } from "./native.ts";

const execute = promisify(execFile);
const MiB = 2 ** 20;

/** Free space a host keeps on the filesystem that holds root images and work disks. */
export const diskFloorBytes = 10 * 2 ** 30;
/**
 * A growing disk needs this much free above the disk floor before its guest starts or takes another job. Nothing
 * reserves it: a guest that promises no space holds none back, and pauses if others take the room first.
 */
const growingRoomBytes = 16 * 2 ** 30;
/** The virtio-blk serial a native guest finds its work disk by. */
export const workDiskSerial = "fabric-work";
const minimumMiB = 16;
const provisionalMiB = 8192;
/**
 * One inode for every 8 KiB, twice the formatter's default: a build's many small files run out of inodes before
 * bytes. The guest is told this spacing, so a disk it formats and a disk it checks follow the same rule.
 */
export const workDiskBytesPerInode = 8192;
/** statfs reports 0x1a for APFS. */
const apfs = 0x1an;
const allocating = new Map<bigint, Promise<void>>();

/**
 * One native VM's private writable disk: a regular file whose every block is allocated on the host before the guest
 * starts. `filesystem` says who makes its ext4 filesystem: the host, which names the one it made, or the guest at
 * boot. Whoever holds this owns the file and ends that with releaseWorkDisk.
 */
export interface WorkDisk {
  /** The file takes host space as the guest writes and gives it back when the guest deletes. */
  readonly grows?: true;
  readonly path: string;
  readonly bytes: number;
  readonly filesystem: { readonly madeBy: "host"; readonly uuid: string } | { readonly madeBy: "guest" };
}

type DiskIdentity = { path: string; dev: bigint; ino: bigint };
const ownedDisks = new WeakMap<WorkDisk, DiskIdentity>();
/** The space each growing disk shares with the others of its directory. */
const sharedSpace = new WeakMap<WorkDisk, ReturnType<typeof growingSpace>>();

function sameIdentity(first: Pick<DiskIdentity, "dev" | "ino"> | undefined, second: Pick<DiskIdentity, "dev" | "ino">) {
  return first?.dev === second.dev && first.ino === second.ino;
}

function unlinkOwned(path: string, identity: Pick<DiskIdentity, "dev" | "ino">) {
  if (sameIdentity(lstatSync(path, { bigint: true, throwIfNoEntry: false }), identity)) unlinkSync(path);
}

/**
 * Unlink the disk. A VM that still has it open keeps its blocks, and the host keeps counting them, until it exits.
 * This never rejects, so a caller's other cleanup always runs. A file that could not be removed is reported as a
 * process warning and stays counted as used space. A later allocator sweeps it after its owner exits.
 */
export async function releaseWorkDisk(disk: WorkDisk) {
  try {
    const owned = ownedDisks.get(disk);
    if (!owned) await rm(disk.path, { force: true });
    else if (process.platform !== "darwin") unlinkOwned(owned.path, owned);
    else {
      const { path } = owned;
      if (!sameIdentity(lstatSync(path, { bigint: true, throwIfNoEntry: false }), owned)) return;
      // APFS reclaims the blocks on the last close, which can block mount lease renewal.
      await using file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
        if (sameIdentity(lstatSync(path, { bigint: true, throwIfNoEntry: false }), owned)) throw error;
        return undefined;
      });
      if (file && sameIdentity(await file.stat({ bigint: true }), owned)) unlinkOwned(path, owned);
    }
  }
  catch (error) { process.emitWarning(new Error(`Could not remove the work disk ${disk.path}`, { cause: error })); }
}

/** The host cannot give this disk without going below its floor. Another host may, and so may this one later. */
export class WorkDiskRefused extends Error {
  readonly needBytes: number;
  readonly availableBytes: number;
  constructor(needBytes: number, availableBytes: number) {
    super(`A native guest's work disk needs ${needBytes} bytes of disk space, with ${Math.max(0, availableBytes)} available above the disk floor and pending root images`);
    this.name = "WorkDiskRefused";
    this.needBytes = needBytes;
    this.availableBytes = availableBytes;
  }
}

/** The host cannot prepare or verify the work disk or lacks a required filesystem tool. */
export class WorkDiskUnsupported extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkDiskUnsupported";
  }
}

export interface WorkDiskOptions {
  floorBytes?: number;
  /** Bytes already promised to other files on `filesystem`, the work disks' device, and not yet allocated: a root upload in flight. */
  pendingBytes?: (filesystem: bigint) => number;
  /** Idle files that reclaim can remove on the work disk's filesystem. */
  reclaimableBytes?: (filesystem: bigint) => number;
  /** Make room for this many bytes on `filesystem`, for example by removing idle cached root images. Called before a refusal. */
  reclaim?: (bytes: number, signal: AbortSignal, filesystem: bigint) => Promise<void>;
  /** The filesystem's free bytes. */
  freeBytes?: () => number;
}

/** A work disk's size when its caller names none: FABRIC_WORK_DISK_MIB, or 8192 MiB. */
export function defaultWorkDiskMiB() {
  const text = process.env.FABRIC_WORK_DISK_MIB;
  return text === undefined || text === "" ? provisionalMiB : parseWorkDiskMiB(text, "FABRIC_WORK_DISK_MIB");
}

export function parseWorkDiskMiB(text: string, label: string) {
  const mib = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(mib * MiB) || mib < minimumMiB) {
    throw new Error(`${label} must be an integer of at least ${minimumMiB}`);
  }
  return mib;
}

/** Where a direct caller's work disks go, under the native helper cache. */
export function defaultWorkDiskDirectory() {
  return join(cacheDirectory(), "work-disks");
}

/** Whether a process with this ID exists. A reused ID answers for its new owner. */
export function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return field(error, "code") === "EPERM";
  }
}

const formatter = () => ({ ...process.env, PATH: `${process.env.PATH ?? ""}:/usr/sbin:/sbin` });

const toolChecks = new Map<string, Promise<void>>();

/**
 * A Linux host allocates with fallocate and formats with mkfs.ext4. A host without them can run a VM and cannot
 * give it a disk, which is a storage failure and not a missing hypervisor.
 */
export function checkWorkDiskTools() {
  if (process.platform !== "linux") return Promise.resolve();
  const environment = formatter();
  let checked = toolChecks.get(environment.PATH);
  if (!checked) {
    checked = (async () => {
      for (const [tool, flag] of [["fallocate", "--version"], ["mkfs.ext4", "-V"]] as const) {
        await execute(tool, [flag], { env: environment, timeout: 5000 }).catch(error => {
          throw new WorkDiskUnsupported(`Native guests keep their files on a disk this host cannot make. ${tool} ${flag} failed: ` +
            `${String(field(error, "message")).split("\n")[0]}. Install util-linux and e2fsprogs.`);
        });
      }
    })();
    toolChecks.set(environment.PATH, checked);
    void checked.catch(() => toolChecks.delete(environment.PATH));
  }
  return checked;
}

async function allocated(file: FileHandle, path: string, bytes: number, step: string) {
  const info = await file.stat();
  if (info.size !== bytes || info.blocks * 512 < bytes) {
    throw new Error(`${path} holds ${info.blocks * 512} allocated bytes of ${bytes} after ${step}`);
  }
}

function descriptorPath(file: FileHandle, path: string) {
  return process.platform === "linux" ? `/proc/self/fd/${file.fd}` : path;
}

async function runDiskTool(tool: string, args: string[], file: FileHandle, path: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const disk = "/proc/self/fd/3";
  const child = spawn(tool, [...args, disk], {
    env: formatter(), signal, killSignal: "SIGKILL", stdio: ["ignore", "ignore", "pipe", file.fd],
  });
  let stderr = "";
  let failure: Error | undefined;
  child.stderr?.setEncoding("utf8").on("data", chunk => { stderr = (stderr + chunk).slice(-4096); });
  child.on("error", error => { failure = error; });
  const code = await new Promise<number | null>(resolve => child.once("close", resolve));
  signal.throwIfAborted();
  if (failure || code !== 0) {
    stderr = stderr.replaceAll(disk, () => path).trim();
    throw Object.assign(new Error(`${tool} failed for ${path}: ${stderr || failure?.message || `exit ${code}`}`, { cause: failure }), { stderr });
  }
}

/**
 * On macOS Node has no F_PREALLOCATE. APFS can allocate a replacement block when a snapshot or clone holds
 * the old one, so prewriting the file cannot guarantee space for subsequent writes.
 */
async function preallocate(file: FileHandle, path: string, bytes: number, signal: AbortSignal) {
  if (process.platform === "linux") {
    await runDiskTool("fallocate", ["-l", String(bytes)], file, path, signal);
  } else {
    const zeros = Buffer.alloc(MiB);
    for (let at = 0; at < bytes; at += zeros.length) {
      signal.throwIfAborted();
      await file.write(zeros, 0, Math.min(zeros.length, bytes - at), at);
    }
    await file.sync();
  }
  await allocated(file, path, bytes, "allocation");
}

/**
 * mkfs.ext4 can discard the file's preallocated blocks unless given nodiscard. A growing disk is a new sparse file
 * that reads as zeros, so writing out its empty journal would only take host space.
 */
async function formatExt4(file: FileHandle, path: string, bytes: number, grows: boolean, signal: AbortSignal): Promise<WorkDisk["filesystem"]> {
  const uuid = randomUUID();
  await runDiskTool("mkfs.ext4", ["-q", "-F", "-b", "4096", "-I", "256", "-i", String(workDiskBytesPerInode), "-m", "0", "-U", uuid,
    "-O", "quota,project", "-E", `nodiscard,quotatype=prjquota${grows ? ",lazy_journal_init=1" : ""}`],
    file, path, signal);
  if (!grows) await allocated(file, path, bytes, "formatting");
  const superblock = Buffer.alloc(1024);
  await file.read(superblock, 0, 1024, 1024);
  const id = superblock.subarray(0x68, 0x78).toString("hex");
  const made = `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;
  const inodes = superblock.readUInt32LE(0x00), freeInodes = superblock.readUInt32LE(0x10);
  const blockBytes = 1024 << superblock.readUInt32LE(0x18);
  const blocks = superblock.readUInt32LE(0x04) + superblock.readUInt32LE(0x150) * 2 ** 32;
  const freeBlocks = superblock.readUInt32LE(0x0c) + superblock.readUInt32LE(0x158) * 2 ** 32;
  if (superblock.readUInt16LE(0x38) !== 0xef53 || made !== uuid || blocks * blockBytes !== bytes ||
      freeInodes < bytes / workDiskBytesPerInode / 2 || freeInodes > inodes || freeBlocks * blockBytes < bytes / 2) {
    throw new Error(`mkfs.ext4 left ${path} with filesystem ${made} of ${blocks * blockBytes} bytes, ${freeBlocks * blockBytes} free, and ${freeInodes} free inodes`);
  }
  return { madeBy: "host", uuid };
}

async function unsupportedBacking(directory: string): Promise<string | undefined> {
  if (showsDiskBacking(process.platform)) {
    const backing = await diskBacking(directory);
    return backing.kind === "disk" ? backing.unreservable : backing.why;
  }
  const { type } = await statfs(directory, { bigint: true });
  if (process.platform === "darwin" && type === apfs) return undefined;
  return `${directory} is on a filesystem of type 0x${type.toString(16)}, not ${process.platform === "darwin" ? "APFS" : "a supported local disk"}`;
}

/** Verify an allocated work disk and hold the same regular file open for attachment. */
export async function pinWorkDisk(disk: WorkDisk) {
  const owned = ownedDisks.get(disk);
  const path = owned?.path ?? resolve(disk.path);
  const refuse = (why: string) => new WorkDiskUnsupported(`Cannot attach work disk ${path}. ${why}`);
  const space = sharedSpace.get(disk);
  if (disk.grows && !space) throw refuse("Only allocate() makes a growing disk.");
  const file = await open(path, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(error => { throw refuse(`Cannot open the disk (${String(field(error, "code"))}).`); });
  try {
    const info = await file.stat({ bigint: true });
    if (!info.isFile() || (owned && !sameIdentity(info, owned))) {
      throw refuse("The allocated regular file has been replaced.");
    }
    const backing = descriptorPath(file, path);
    const problem = await unsupportedBacking(backing);
    if (problem) throw refuse(problem);
    if (!Number.isSafeInteger(disk.bytes) || disk.bytes <= 0 || info.size !== BigInt(disk.bytes) || (!disk.grows && info.blocks * 512n < info.size)) {
      throw refuse(`The file does not hold ${disk.bytes} fully allocated bytes.`);
    }
    const current = await lstat(path, { bigint: true });
    if (!sameIdentity(current, info)) throw refuse("The allocated regular file has been replaced.");
    ownedDisks.set(disk, { path, dev: info.dev, ino: info.ino });
    return { file, path, space };
  } catch (error) {
    await file.close();
    throw error;
  }
}

const outOfSpace = (error: unknown) => String(field(error, "stderr")).includes("No space left");

/**
 * Open the directory that holds this process's work disks. It must be on a local filesystem whose reservations the
 * host can verify. Files a dead process left are removed. A VM dies with the process that started it, so such a
 * file has no reader. A reused process ID keeps one until that process exits too.
 */
export async function openWorkDisks(location: string, { floorBytes = diskFloorBytes, pendingBytes = () => 0, reclaimableBytes, reclaim, freeBytes }: WorkDiskOptions = {}) {
  await checkWorkDiskTools();
  await mkdir(location, { recursive: true, mode: 0o700 });
  const directory = await realpath(location);
  const backingError = (why: string) => new WorkDiskUnsupported(`Native guests keep their files on a local disk. ${why}. Put FABRIC_HOME on a local disk.`);
  const directoryChanged = () => backingError(`The work disk directory ${directory} has changed`);
  const openDirectory = () => open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    .catch(error => { throw backingError(`Cannot open the work disk directory ${directory} (${String(field(error, "code"))})`); });
  let identity: BigIntStats;
  {
    await using handle = await openDirectory();
    const backing = descriptorPath(handle, directory);
    identity = await handle.stat({ bigint: true });
    const problem = await unsupportedBacking(backing);
    if (problem) throw backingError(problem);
    for (const name of await readdir(backing)) {
      const owner = /^(\d+)\.[a-f0-9-]{36}\.img$/.exec(name)?.[1];
      if (owner !== undefined && !alive(Number(owner))) {
        checkDirectory();
        const path = join(backing, name);
        const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
        if (entry && !entry.isDirectory()) unlinkOwned(path, entry);
      }
    }
    checkDirectory();
  }
  const device = identity.dev;

  function checkDirectory(opened = identity) {
    const current = lstatSync(directory, { bigint: true, throwIfNoEntry: false });
    if (!sameIdentity(current, identity) || current?.birthtimeNs !== identity.birthtimeNs ||
        !sameIdentity(opened, identity) || opened.birthtimeNs !== identity.birthtimeNs) throw directoryChanged();
  }

  /** Free space through a growing disk's own file, which stays readable when the directory is gone. */
  const space = growingSpace(floorBytes, fd => free(`/proc/self/fd/${fd}`) - pendingBytes(device),
    async () => { await reclaim?.(0, new AbortController().signal, device); });
  const free = freeBytes ?? ((backing: string) => {
    const { bavail, bsize } = statfsSync(backing);
    return bavail * bsize;
  });

  function usable(backing: string) {
    checkDirectory();
    return free(backing) - floorBytes - pendingBytes(device);
  }

  async function inTurn<T>(signal: AbortSignal, allocation: () => Promise<T>) {
    const ahead = allocating.get(device) ?? Promise.resolve();
    const done = Promise.withResolvers<void>();
    const turn = ahead.then(() => done.promise);
    allocating.set(device, turn);
    void turn.then(() => { if (allocating.get(device) === turn) allocating.delete(device); });
    try {
      await abortable(() => ahead, signal);
      return await allocation();
    } finally {
      done.resolve();
    }
  }

  return {
    directory,
    /** Why the guest on a growing disk should take no more jobs now. */
    growthRefusal() {
      try {
        const available = usable(directory);
        if (available < growingRoomBytes) return new WorkDiskRefused(growingRoomBytes, available).message;
      } catch {
        return "Cannot check available space for the growing work disk.";
      }
    },
    admissionRefusal(mib: number) {
      try {
        const bytes = mib * MiB;
        const available = usable(directory);
        if (bytes <= available) return;
        const afterReclaim = available + (reclaimableBytes?.(device) ?? 0);
        if (bytes > afterReclaim) return new WorkDiskRefused(bytes, afterReclaim).message;
      } catch {
        return "Cannot check available space for native work disks.";
      }
    },
    /** Only a Linux host can punch holes in a disk its guest has open, so a Mac allocates every disk in full. */
    async allocate(mib: number, signal: AbortSignal, { grows = false }: { grows?: boolean } = {}): Promise<WorkDisk> {
      grows &&= process.platform === "linux";
      if (!Number.isSafeInteger(mib * MiB) || !Number.isInteger(mib) || mib < minimumMiB) throw new RangeError(`A work disk takes at least ${minimumMiB} MiB`);
      signal.throwIfAborted();
      const bytes = mib * MiB;
      const needs = grows ? Math.min(bytes, growingRoomBytes) : bytes;
      const name = `${process.pid}.${randomUUID()}.img`;
      const path = join(directory, name);
      const checkFile = (info: BigIntStats) => {
        checkDirectory();
        if (!sameIdentity(lstatSync(path, { bigint: true, throwIfNoEntry: false }), info)) {
          throw new WorkDiskUnsupported(`The allocated work disk ${path} has been replaced`);
        }
      };
      const { handle, file, info, entry } = await inTurn(signal, async () => {
        const handle = await openDirectory();
        const backing = descriptorPath(handle, directory);
        const entry = join(backing, name);
        let file: FileHandle | undefined;
        let info: BigIntStats | undefined;
        try {
          checkDirectory(await handle.stat({ bigint: true }));
          signal.throwIfAborted();
          if (needs > usable(backing) && reclaim) {
            checkDirectory();
            await reclaim(needs, signal, device);
          }
          signal.throwIfAborted();
          const beforeAllocation = usable(backing);
          if (needs > beforeAllocation) throw new WorkDiskRefused(needs, beforeAllocation);
          checkDirectory();
          file = await open(entry, "wx+", 0o600);
          info = await file.stat({ bigint: true });
          checkFile(info);
          if (info.dev !== device) throw directoryChanged();
          if (grows) await file.truncate(bytes);
          else await preallocate(file, path, bytes, signal);
          checkFile(info);
          const afterAllocation = usable(backing);
          if (afterAllocation < 0) throw new WorkDiskRefused(bytes, afterAllocation + bytes);
          return { handle, file, info, entry };
        } catch (error) {
          try {
            if (info) unlinkOwned(entry, info);
            if (outOfSpace(error)) throw new WorkDiskRefused(bytes, usable(backing));
            throw error;
          } finally {
            try { await file?.close(); }
            finally { await handle.close(); }
          }
        }
      });
      try {
        signal.throwIfAborted();
        checkFile(info);
        const filesystem = process.platform === "linux" ? await formatExt4(file, path, bytes, grows, signal) : { madeBy: "guest" } as const;
        checkFile(info);
        signal.throwIfAborted();
        const disk = { path, bytes, filesystem, ...(grows && { grows: true as const }) };
        ownedDisks.set(disk, { path, dev: info.dev, ino: info.ino });
        if (grows) sharedSpace.set(disk, space);
        return disk;
      } catch (error) {
        unlinkOwned(entry, info);
        throw error;
      } finally {
        try { await file.close(); }
        finally { await handle.close(); }
      }
    },
  };
}

export type WorkDisks = Awaited<ReturnType<typeof openWorkDisks>>;
