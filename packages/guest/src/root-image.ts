import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, lstatSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { chmod, link, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import type { BigIntStats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { basename, join, posix } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { decodeJsonText, guestRootBuilder, parseGuestRoot, parseSha256 } from "@fabric/contract";
import type { GuestRoot } from "@fabric/contract";
import { field, isRecord } from "@fabric/contract/wire";
import { runNativeJob } from "./native-job.ts";
import type { RunNativeJobOptions } from "./native-job.ts";
import { DiskBackingError, requireDisk } from "./disk-backing.ts";
import { tryRootBuildLock } from "./root-build-lock.ts";
import { alive } from "./work-disk.ts";

/** The archive cannot become a root: it is missing, not a file, compressed, not a tar, or holds an entry the builder cannot unpack. */
export class RootArchiveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RootArchiveError";
  }
}

/** FABRIC_HOME/roots/<key>/root.json, beside root.img. */
export interface RootManifest {
  format: 1;
  architecture: string;
  filesystem: "ext2";
  source: { path: string; bytes: number; mtimeNs: string; sha256: string; entries: number };
  /** Older manifests lack the file identity and cannot authorize eviction. */
  image: { bytes: number; ino?: string; mtimeNs?: string };
  /** The digest of the native image whose BusyBox built this root. */
  builtWith: string;
  buildMs: number;
  builtAt: string;
}

/** A private link that keeps an image available until its consumer releases it. */
interface RootImageLease extends AsyncDisposable { readonly image: string }

/** A root image ready to attach. Keep its lease until every boot/transfer using it has ended. `sha256` is the archive's. */
export type PreparedRoot = RootImageLease & { sha256: string } & ({ cache: "hit" } | { cache: "miss"; buildMs: number });

export interface PrepareRootOptions extends Pick<RunNativeJobOptions, "imageDir" | "assetBase" | "checkoutHints" | "signal" | "workDiskDir"> {
  /** Where images are kept. The CLI passes FABRIC_HOME/roots. */
  cacheDir: string;
  /** Called once when this call starts building, which can take minutes for a large archive. */
  onBuild?: () => void;
}

interface ArchiveScan {
  sha256: string;
  entries: number;
  lastEntryEnd: number;
  /** Each symbolic link's path, as bytes in a latin1 string, with the owner the archive gives it. */
  symlinks: Map<string, string>;
}

const block = 512;
const imageBlock = 4096;
const inodeBytes = 256;
const compressed: [magic: number[], name: string][] = [[[0x1f, 0x8b], "gzip"], [[0x42, 0x5a, 0x68], "bzip2"],
  [[0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00], "xz"], [[0x28, 0xb5, 0x2f, 0xfd], "zstd"]];

function text(header: Buffer, start: number, length: number) {
  const end = header.indexOf(0, start);
  return header.toString("latin1", start, end === -1 || end > start + length ? start + length : end);
}

/** A tar number is octal text, or base-256 when the first byte has its high bit set. */
function number(header: Buffer, start: number, length: number) {
  if (header[start]! & 0x80) {
    let value = header[start]! & 0x7f;
    for (let index = start + 1; index < start + length; index++) value = value * 256 + header[index]!;
    return value;
  }
  const value = Number.parseInt(text(header, start, length).trim() || "0", 8);
  return Number.isNaN(value) ? -1 : value;
}

function checksumMatches(header: Buffer) {
  let sum = 8 * 32;
  for (let index = 0; index < block; index++) if (index < 148 || index >= 156) sum += header[index]!;
  return sum === number(header, 148, 8);
}

/** The records of a pax extended header: `LENGTH KEY=VALUE\n`, where LENGTH counts the whole record. */
function paxRecords(data: Buffer) {
  const records = new Map<string, string>();
  for (let offset = 0; offset < data.length;) {
    const space = data.indexOf(0x20, offset);
    const length = space === -1 ? NaN : Number(data.toString("latin1", offset, space));
    if (!Number.isSafeInteger(length) || length <= space - offset + 1 || offset + length > data.length) break;
    const record = data.toString("latin1", space + 1, offset + length - 1);
    const equals = record.indexOf("=");
    if (equals > 0) records.set(record.slice(0, equals), record.slice(equals + 1));
    offset += length;
  }
  return records;
}

/**
 * One pass over an uncompressed tar: its SHA-256, its entry count, and the owner of every symbolic
 * link. BusyBox tar, which unpacks the archive, creates each link as root and never changes it.
 */
async function scanArchive(archive: string, signal?: AbortSignal, onHeader?: (data: Buffer, path: string, offset: number) => void): Promise<ArchiveScan> {
  const hash = createHash("sha256");
  const symlinks = new Map<string, string>();
  const refuse = (why: string) => new RootArchiveError(`${archive} ${why}`);
  let entries = 0, offset = 0, ended = false, zeroBlocks = 0;
  let skip = 0, pending: Buffer = Buffer.alloc(0);
  let meta: { type: string; data: Buffer[]; left: number } | undefined;
  let longName: string | undefined, pax = new Map<string, string>();
  const notTar = (start: Buffer) => {
    const format = compressed.find(([magic]) => magic.every((byte, index) => start[index] === byte))?.[1];
    return refuse(format ? `is ${format}-compressed. A root archive is an uncompressed tar, so decompress it first.`
      : "is not an uncompressed tar archive.");
  };
  const header = (data: Buffer) => {
    if (data.every(byte => byte === 0)) {
      ended = ++zeroBlocks === 2;
      return;
    }
    zeroBlocks = 0;
    if (!checksumMatches(data)) throw offset > 0 ? refuse(`is not a valid tar archive: the header at byte ${offset} is damaged.`) : notTar(data);
    const type = String.fromCharCode(data[156] || 0x30), size = number(data, 124, 12);
    if (!Number.isSafeInteger(size) || size < 0) throw refuse(`is not a valid tar archive: the header at byte ${offset} has no valid size.`);
    if ("xgLK".includes(type)) {
      if (size > 1 << 20) throw refuse(`has an extended header of ${size} bytes at byte ${offset}.`);
      meta = { type, data: [], left: size };
      skip = Math.ceil(size / block) * block;
      return;
    }
    // Old GNU headers use the POSIX prefix field for different data, including timestamps.
    const prefix = text(data, 257, 6) === "ustar" ? text(data, 345, 155) : "";
    const path = (pax.get("path") ?? longName ?? (prefix ? `${prefix}/` : "") + text(data, 0, 100)).replace(/^(\.?\/)+/, "");
    onHeader?.(data, path, offset);
    for (const key of ["size", "uid", "gid"]) {
      if (pax.has(key)) throw refuse(`holds ${JSON.stringify(path)} with a pax ${key} record, which the image builder cannot unpack.`);
    }
    entries++;
    if (type === "2") symlinks.set(path, `${number(data, 108, 8)}:${number(data, 116, 8)}`);
    else symlinks.delete(path);
    longName = undefined;
    pax = new Map();
    // Links, devices, directories and FIFOs carry no data whatever their size field says.
    skip = "123456".includes(type) ? 0 : Math.ceil(size / block) * block;
  };
  for await (const chunk of createReadStream(archive, { highWaterMark: 1 << 20, ...(signal && { signal }) }) as AsyncIterable<Buffer>) {
    hash.update(chunk);
    for (let at = 0; at < chunk.length && !ended;) {
      if (skip > 0) {
        const take = Math.min(skip, chunk.length - at);
        if (meta && meta.left > 0) {
          const data = chunk.subarray(at, at + Math.min(take, meta.left));
          meta.data.push(Buffer.from(data));
          meta.left -= data.length;
        }
        skip -= take;
        at += take;
        offset += take;
        if (skip === 0 && meta) {
          const data = Buffer.concat(meta.data);
          if (meta.type === "x") pax = paxRecords(data);
          else if (meta.type === "L") longName = text(data, 0, data.length);
          meta = undefined;
        }
        continue;
      }
      const take = Math.min(block - pending.length, chunk.length - at);
      pending = pending.length ? Buffer.concat([pending, chunk.subarray(at, at + take)]) : chunk.subarray(at, at + take);
      at += take;
      if (pending.length < block) break;
      header(pending);
      pending = Buffer.alloc(0);
      offset += block;
    }
  }
  if (entries === 0) throw notTar(pending);
  if (!ended && (skip > 0 || pending.length > 0)) throw refuse("is truncated: it ends inside an entry.");
  return { sha256: hash.digest("hex"), entries, lastEntryEnd: offset - zeroBlocks * block, symlinks };
}

function exportedPath(archive: string, path: string) {
  if (path.includes("\0") || path.split("/").includes("..")) {
    throw new RootArchiveError(`${archive} has an unsafe entry name ${JSON.stringify(path)}.`);
  }
  return posix.normalize(`/${path}`).replace(/\/$/, "");
}

/** Append a prepared /workspace tar to a leased container archive, replacing its end blocks. */
export async function composeWorkspaceArchive(base: string, workspace: string, output: string, signal: AbortSignal) {
  const { lastEntryEnd } = await scanArchive(base, signal, (_header, path) => {
    const name = exportedPath(base, path);
    if (name === "/workspace" || name.startsWith("/workspace/")) {
      throw new RootArchiveError("The container image already contains /workspace, which fabric groups reserves for its workspace.");
    }
  });
  async function* entries() {
    yield* createReadStream(base, { end: lastEntryEnd - 1, signal });
    yield* createReadStream(workspace, { signal });
  }
  await pipeline(entries(), createWriteStream(output, { flags: "wx", mode: 0o600 }), { signal });
}

/** Resolve a bare image user as the native agent does, for a regular /etc/passwd in the archive. */
export async function archiveUser(archive: string, user: string, signal: AbortSignal) {
  const parseId = (value: string | undefined) => value !== undefined && /^\d+$/.test(value) && Number(value) <= 0xffffffff ? Number(value) : undefined;
  const numeric = parseId(user);
  let passwd: { offset: number; size: number } | undefined;
  let etcIsDirectory = true;
  await scanArchive(archive, signal, (header, path, offset) => {
    switch (exportedPath(archive, path)) {
      case "/etc": etcIsDirectory = header[156] === 0x35; break;
      case "/etc/passwd": {
        const size = number(header, 124, 12);
        if (header[156] !== 0 && header[156] !== 0x30 || size > 1 << 20) {
          throw new RootArchiveError(`Cannot resolve image user ${JSON.stringify(user)} from this /etc/passwd. Use a numeric UID:GID.`);
        }
        passwd = { offset: offset + block, size };
        break;
      }
    }
  });
  if (!etcIsDirectory) throw new RootArchiveError(`Cannot resolve image user ${JSON.stringify(user)} through this /etc. Use a numeric UID:GID.`);
  if (passwd?.size) {
    const chunks = [];
    for await (const chunk of createReadStream(archive, { start: passwd.offset, end: passwd.offset + passwd.size - 1, signal })) {
      chunks.push(chunk);
    }
    for (const line of Buffer.concat(chunks).toString("utf8").split("\n")) {
      const [name, , uidText, gidText, , home] = line.split(":");
      const uid = parseId(uidText), gid = parseId(gidText);
      if (home !== undefined && uid !== undefined && gid !== undefined && (numeric === undefined ? name === user : uid === numeric)) {
        return { uid, gid };
      }
    }
  }
  if (numeric !== undefined) return { uid: numeric, gid: numeric };
  throw new RootArchiveError(`The container image has no user ${JSON.stringify(user)}.`);
}

// Docker's empty container layer adds these paths or changes their directory mtimes.
// Keep the exported image's other timestamps and metadata intact.
const containerStubs = new Set([
  ".dockerenv", "dev", "dev/console", "dev/pts", "dev/shm", "etc", "etc/hostname", "etc/hosts", "etc/mtab", "etc/resolv.conf", "proc", "sys",
]);

export async function normalizeContainerArchive(archive: string, workingDir?: string, signal?: AbortSignal) {
  const directories = new Set<string>();
  let parent = "";
  for (const part of workingDir?.split("/").filter(Boolean) ?? []) {
    parent = parent ? `${parent}/${part}` : part;
    directories.add(parent);
  }
  const headers = new Map<number, Buffer>();
  await scanArchive(archive, signal, (raw, path, offset) => {
    const name = path.replace(/\/$/, "");
    if (!containerStubs.has(name) && !(raw[156] === 0x35 && directories.has(name))) return;
    const header = Buffer.from(raw);
    header.write("00000000000\0", 136, "ascii");
    header.fill(32, 148, 156);
    const checksum = header.reduce((total, byte) => total + byte, 0);
    header.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148, "ascii");
    headers.set(offset, header);
  });
  const file = await open(archive, "r+");
  try {
    for (const [offset, header] of headers) {
      signal?.throwIfAborted();
      const { bytesWritten } = await file.write(header, 0, block, offset);
      if (bytesWritten !== block) throw new RootArchiveError(`Could not normalize Docker's exported archive ${archive}.`);
    }
  } finally {
    await file.close();
  }
}

/** `chown -h` lines for a shell. A path is bytes, quoted so that no byte in it reaches the shell as syntax. */
function symlinkOwners(symlinks: Map<string, string>) {
  const byOwner = new Map<string, string[]>();
  for (const [path, owner] of symlinks) {
    const paths = byOwner.get(owner) ?? [];
    if (!paths.length) byOwner.set(owner, paths);
    paths.push(path);
  }
  const lines: string[] = [];
  for (const [owner, paths] of byOwner) {
    let line = "";
    for (const path of paths) {
      if (line.length > 60_000) {
        lines.push(line);
        line = "";
      }
      line += `${line ? "" : `chown -h ${owner}`} './${path.replaceAll("'", `'\\''`)}'`;
    }
    lines.push(line);
  }
  return Buffer.from(lines.join("\n") + "\n", "latin1");
}

/** An ext2 filesystem of 4 KiB blocks that holds the archive: its bytes, two blocks and an inode for each entry, and slack. */
function imageSize(archiveBytes: number, entries: number) {
  const inodes = entries + Math.ceil(entries / 8) + 64;
  const dataBlocks = Math.ceil(archiveBytes / imageBlock);
  const blocks = dataBlocks + Math.ceil(dataBlocks / 64) + 2 * entries + Math.ceil(inodes * inodeBytes / imageBlock) + 65536;
  return { bytes: blocks * imageBlock, inodes, bytesPerInode: Math.floor(blocks * imageBlock / inodes) };
}

// BusyBox mke2fs ignores -N, so -i sizes the inode table. The archive's owners are numbers:
// without --numeric-owner tar would look a user name up in the builder's own /etc/passwd.
const buildScript = `set -eu
disk() { for d in /sys/block/vd*; do if [ "$(cat "$d/serial")" = "$1" ]; then echo "/dev/\${d##*/}"; fi; done; }
image=$(disk fabric-image)
mke2fs -F -b ${imageBlock} -I ${inodeBytes} -i "$1" -m 0 "$image" >/dev/null
mkdir /image
mount -t ext4 "$image" /image
rmdir /image/lost+found
tar -xpf "$(disk fabric-archive)" -C /image --numeric-owner
cd /image
. /dev/stdin
cd /
sync
umount /image
`;

/** The work disk of a root builder's VM. The builder unpacks onto the image disk, so this one holds a mount point. */
export const builderWorkDiskMiB = 64;
type BuilderOptions = Omit<PrepareRootOptions, "cacheDir" | "onBuild"> & Pick<RunNativeJobOptions, "workDisk">;

async function buildImage(source: string, archive: string, image: string, bytesPerInode: number, scan: ArchiveScan, native: BuilderOptions) {
  const build = await runNativeJob("sh", ["-c", buildScript, "fabric-root", String(bytesPerInode)], {
    workDiskMiB: builderWorkDiskMiB, ...native, ...guestRootBuilder, timeoutMs: 3_600_000, input: symlinkOwners(scan.symlinks),
    disks: [{ host: image, serial: "fabric-image", readOnly: false }, { host: source, serial: "fabric-archive", readOnly: true }],
  });
  if (build.exitCode !== 0) {
    throw new Error(`Could not build a root image from ${archive}: the builder exited with ${build.exitCode ?? build.signal}.\n` +
      build.stderr.toString().trim());
  }
  return build;
}

/** v1 identifies the ext2 sizing, archive extraction and ownership recipe used by format-1 cache entries. */
export function rootBuilderIdentity(nativeDigest: string) {
  const identity = parseSha256(createHash("sha256").update(`fabric-root/ext2/v1\0${nativeDigest}`).digest("hex"));
  if (!identity.ok) throw new Error(identity.error.message);
  return identity.value;
}

function localRootKey(source: string, info: { size: bigint; mtimeNs: bigint }) {
  return createHash("sha256").update(`fabric-root-1\0${source}\0${info.size}\0${info.mtimeNs}`).digest("hex");
}

function containerKey(source: string, kind: "root" | "archive") {
  const recipe = kind === "root" ? "fabric-container-root-2" : "fabric-container-archive-1";
  return createHash("sha256").update(`${recipe}\0${source}`).digest("hex");
}

async function cacheFile(path: string) {
  const info = await cacheStat(path);
  return info?.isFile() ? info : undefined;
}

async function cacheStat(path: string) {
  try { return await lstat(path, { bigint: true }); }
  catch (error) {
    if (!missing(error)) throw error;
  }
}

function missing(error: unknown) {
  return field(error, "code") === "ENOENT" || field(error, "code") === "ENOTDIR";
}

function sameFile(info: BigIntStats | undefined, expected: BigIntStats) {
  return info?.dev === expected.dev && info.ino === expected.ino;
}

function fileAt(path: string) {
  return lstatSync(path, { bigint: true, throwIfNoEntry: false });
}

// A pin owns one hard link, never a replacement file or other children.
async function releasePin(directory: string, owner: BigIntStats, pinned: string, expected: BigIntStats) {
  if (!sameFile(fileAt(directory), owner)) return;
  if (sameFile(fileAt(pinned), expected)) unlinkSync(pinned);
  try { rmdirSync(directory); }
  catch (error) {
    if (!missing(error) && field(error, "code") !== "ENOTEMPTY") throw error;
  }
}

async function pinImage(image: string, cacheDir: string, key: string, expected: BigIntStats): Promise<RootImageLease | undefined> {
  // Keep the link on the cache filesystem, outside the directory a newer build sweeps.
  const directory = join(cacheDir, `${key}.${process.pid}.${randomUUID()}.pin`);
  await mkdir(directory, { mode: 0o700 });
  const owner = await lstat(directory, { bigint: true });
  const pinned = join(directory, basename(image));
  let kept = false;
  try {
    await requireDisk(image, cacheContents);
    await link(image, pinned);
    const info = await cacheFile(pinned);
    if (!info || !sameFile(info, expected) || info.size !== expected.size || info.mtimeNs !== expected.mtimeNs) return;
    await requireDisk(pinned, cacheContents);
    kept = true;
  } catch (error) {
    if (!(error instanceof DiskBackingError) && !["ENOENT", "EXDEV"].includes(String(field(error, "code")))) throw error;
    return;
  } finally {
    if (!kept) await releasePin(directory, owner, pinned, expected);
  }
  let closing: Promise<void> | undefined;
  return { image: pinned, [Symbol.asyncDispose]() {
    return closing ??= releasePin(directory, owner, pinned, expected);
  } };
}

/** Lease a complete local build when its source is still the same path, size and mtime. */
export async function cachedRootSource(archive: string, cacheDir: string) {
  const source = await realpath(archive);
  const info = await stat(source, { bigint: true });
  if (!info.isFile()) return;
  const key = localRootKey(source, info);
  const directory = join(cacheDir, key);
  try { await requireDisk(cacheDir, cacheContents); }
  catch (error) {
    if (field(error, "code") === "ENOENT") return;
    throw error;
  }
  if (!await cacheLockFile(cacheDir, key)) return;
  using lock = await tryRootBuildLock(directory + ".build.lock");
  if (!lock) return;
  const facts = await cacheEntryFile(directory, "root.img");
  if (!facts) return;
  const manifest = await cached(directory, facts);
  if (!manifest || manifest.source.path !== source || manifest.source.bytes !== Number(info.size) ||
      manifest.source.mtimeNs !== String(info.mtimeNs)) return;
  const root = parseGuestRoot({ sha256: manifest.source.sha256, archiveBytes: manifest.source.bytes, imageBytes: manifest.image.bytes });
  if (!root.ok) return;
  const builder = rootBuilderIdentity(manifest.builtWith);
  const pin = await pinImage(join(directory, "root.img"), cacheDir, key, facts);
  if (pin) return { ...pin, root: root.value, builder };
}

/** Inspect the archive before placement so a provider can reserve the exact staging footprint. */
export async function inspectRootArchive(path: string, signal?: AbortSignal) {
  const info = await stat(path, { bigint: true }).catch(error => {
    throw new RootArchiveError(`Cannot read the root archive ${path}: ${String(field(error, "code") ?? error)}`);
  });
  if (!info.isFile()) throw new RootArchiveError(`${path} is not a regular file. A root is an uncompressed tar archive.`);
  const scan = await scanArchive(path, signal);
  const current = await stat(path, { bigint: true });
  if (current.ino !== info.ino || current.dev !== info.dev || current.size !== info.size || current.mtimeNs !== info.mtimeNs) {
    throw new RootArchiveError(`${path} changed while inspecting its root archive.`);
  }
  const archiveBytes = Number(info.size);
  const root = parseGuestRoot({ sha256: scan.sha256, archiveBytes, imageBytes: imageSize(archiveBytes, scan.entries).bytes });
  if (!root.ok) throw new RootArchiveError(`${path}: ${root.error.message}`);
  return root.value;
}

/** Build a staged fleet root. The upload owns these paths and publishes the image after this returns. */
export async function buildFleetRoot(archive: string, file: FileHandle, image: string, root: GuestRoot, native: BuilderOptions) {
  const started = performance.now();
  const scan = await scanArchive(archive, native.signal);
  if (scan.sha256 !== root.sha256) throw new RootArchiveError("The uploaded root archive SHA-256 does not match the request.");
  const size = imageSize(root.archiveBytes, scan.entries);
  if (size.bytes !== root.imageBytes) throw new RootArchiveError("The uploaded root archive does not match the declared image size.");
  await file.truncate(size.bytes);
  await buildImage(archive, "the uploaded archive", image, size.bytesPerInode, scan, native);
  await file.sync();
  return Math.round(performance.now() - started);
}

function manifestAt(value: unknown): RootManifest | undefined {
  if (!isRecord(value) || value.format !== 1 || value.filesystem !== "ext2" || typeof value.architecture !== "string" ||
      typeof value.builtWith !== "string" || typeof value.buildMs !== "number" || typeof value.builtAt !== "string") return undefined;
  const { source, image } = value;
  if (!isRecord(source) || typeof source.path !== "string" || typeof source.bytes !== "number" || typeof source.mtimeNs !== "string" ||
      typeof source.sha256 !== "string" || typeof source.entries !== "number" || !isRecord(image) || typeof image.bytes !== "number") return undefined;
  const stamp = typeof image.ino === "string" && typeof image.mtimeNs === "string" &&
    { ino: image.ino, mtimeNs: image.mtimeNs };
  if (!stamp && (image.ino !== undefined || image.mtimeNs !== undefined)) return;
  return { format: 1, architecture: value.architecture, filesystem: "ext2", builtWith: value.builtWith, buildMs: value.buildMs,
    builtAt: value.builtAt, image: { bytes: image.bytes, ...stamp },
    source: { path: source.path, bytes: source.bytes, mtimeNs: source.mtimeNs, sha256: source.sha256, entries: source.entries } };
}

async function cacheEntryFile(directory: string, file: string) {
  const entry = await cacheStat(directory);
  if (!entry?.isDirectory()) return;
  const info = await cacheFile(join(directory, file));
  if (info?.dev === entry.dev) return info;
}

/** The decoded JSON of a small metadata file on the same device as the entry's data file `info`. */
async function entryMetadata(directory: string, name: string, info: BigIntStats) {
  try {
    const path = join(directory, name);
    const metadata = await cacheFile(path);
    if (metadata?.dev !== info.dev || metadata.size > 65536n) return;
    const decoded = decodeJsonText(await readFile(path, "utf8"));
    return decoded.ok ? decoded.value : undefined;
  } catch (error) {
    if (field(error, "code") === "ENOENT") return undefined;
    throw error;
  }
}

/** The manifest of a complete cache entry, or undefined when the directory holds none. */
async function cached(directory: string, info: BigIntStats) {
  const manifest = manifestAt(await entryMetadata(directory, "root.json", info));
  if (!manifest || Number(info.size) !== manifest.image.bytes || !parseSha256(manifest.builtWith).ok ||
      !parseSha256(manifest.source.sha256).ok) return;
  if (manifest.image.ino !== undefined &&
      (manifest.image.ino !== String(info.ino) || manifest.image.mtimeNs !== String(info.mtimeNs))) return;
  return manifest;
}

/**
 * The read-only root image for an uncompressed root filesystem tar, built on first use and kept
 * under `cacheDir`. A later call for the same path, size and mtime returns the image without
 * reading the archive. Dispose the returned lease after every consumer has finished using its image.
 */
export async function prepareRoot(archive: string, options: PrepareRootOptions): Promise<PreparedRoot> {
  const unreadable = (error: unknown) => new RootArchiveError(`Cannot read the root archive ${archive}: ${String(field(error, "code") ?? error)}`);
  const source = await realpath(archive).catch(error => { throw unreadable(error); });
  const facts = () => stat(source, { bigint: true }).catch(error => { throw unreadable(error); });
  const info = await facts();
  if (!info.isFile()) throw new RootArchiveError(`${archive} is not a regular file. A root is an uncompressed tar archive.`);
  return prepare(localRootKey(source, info), source, archive, (_partial, use) =>
    use(source, info, async () => {
      const now = await facts();
      if (now.size !== info.size || now.mtimeNs !== info.mtimeNs) throw new RootArchiveError(`${archive} changed while its root image was being built.`);
    }), options);
}

/** The cache key of a container image's filesystem. An image ID can name a multi-platform index, so the platform is part of it. */
function containerSource(identity: string, platform: ContainerPlatform) {
  return `docker:${identity} ${platform}`;
}

async function exportedArchive(archive: string) {
  const info = await cacheFile(archive);
  if (!info || !owned(info) || info.nlink !== 1n) {
    throw new RootArchiveError(`The exported archive ${archive} must be a private regular file.`);
  }
  await requireDisk(archive, cacheContents);
  return info;
}

/** An immutable container image can be reused before its filesystem is exported. */
export async function prepareContainerRoot(identity: string, platform: ContainerPlatform, reference: string,
  exportArchive: (archive: string) => Promise<void>, options: PrepareRootOptions): Promise<PreparedRoot> {
  const source = containerSource(identity, platform);
  const key = containerKey(source, "root");
  return prepare(key, source, reference, async (partial, use) => {
    const archive = join(partial, "root.tar");
    try {
      await exportArchive(archive);
      return await use(archive, await exportedArchive(archive));
    } finally {
      await rm(archive, { force: true });
    }
  }, options);
}

/** A Linux container platform, such as linux/arm64. */
export type ContainerPlatform = `linux/${string}`;

/** FABRIC_HOME/image-archives/<key>/archive.json, beside root.tar. */
interface ArchiveManifest {
  format: 1;
  source: string;
  reference: string;
  platform: string;
  root: GuestRoot;
  /** The retained archive as it was published. A different file is a damaged entry and is exported again. */
  file: { bytes: number; mtimeNs: string; ino: string };
  builtAt: string;
}

/** A container image's exported filesystem, kept for later runs. Hold the lease until every reader of `archive` has finished. */
export type PreparedArchive = AsyncDisposable & { readonly archive: string; readonly root: GuestRoot; readonly cache: "hit" | "miss" };

async function cachedArchive(directory: string, info: BigIntStats): Promise<ArchiveManifest | undefined> {
  const value = await entryMetadata(directory, "archive.json", info);
  if (!isRecord(value) || value.format !== 1 || typeof value.source !== "string" || typeof value.reference !== "string" ||
      typeof value.platform !== "string" || typeof value.builtAt !== "string") return undefined;
  const root = parseGuestRoot(value.root);
  const file: unknown = value.file;
  if (!isRecord(file)) return undefined;
  const { bytes, mtimeNs, ino } = file;
  if (!root.ok || typeof bytes !== "number" || typeof mtimeNs !== "string" || typeof ino !== "string") return undefined;
  if (Number(info.size) !== bytes || String(info.mtimeNs) !== mtimeNs || String(info.ino) !== ino ||
      bytes !== root.value.archiveBytes) return undefined;
  return { format: 1, source: value.source, reference: value.reference, platform: value.platform, root: root.value,
    file: { bytes, mtimeNs, ino }, builtAt: value.builtAt };
}

/**
 * The exported filesystem of an immutable container image for one platform, and the root it describes, kept under
 * `cacheDir`. A later call for the same image ID and platform exports and reads nothing. It needs no native VM: a
 * fleet provider builds the root image. A missing or damaged entry is exported again, and publishing an entry
 * removes the one an earlier image ID left for the same reference and platform.
 */
export async function prepareContainerArchive(identity: string, platform: ContainerPlatform, reference: string,
  exportArchive: (archive: string) => Promise<void>, { cacheDir, signal, onBuild }: Pick<PrepareRootOptions, "cacheDir" | "signal" | "onBuild">,
): Promise<PreparedArchive> {
  const source = containerSource(identity, platform);
  const key = containerKey(source, "archive");
  const { image, manifest, cache, [Symbol.asyncDispose]: dispose } = await prepareEntry(cacheDir, key, {
    file: "root.tar",
    read: cachedArchive,
    replaces: other => "reference" in other && other.reference === reference && other.platform === platform,
    async build(partial) {
      const archive = join(partial, "root.tar");
      await exportArchive(archive);
      const info = await exportedArchive(archive);
      const scan = await scanArchive(archive, signal);
      const archiveBytes = Number(info.size);
      const root = parseGuestRoot({ sha256: scan.sha256, archiveBytes, imageBytes: imageSize(archiveBytes, scan.entries).bytes });
      if (!root.ok) throw new RootArchiveError(`The exported filesystem of ${reference}: ${root.error.message}`);
      // Every run that reuses the archive reads it. None may change it.
      await chmod(archive, 0o400);
      const manifest: ArchiveManifest = { format: 1, source, reference, platform, root: root.value,
        file: { bytes: archiveBytes, mtimeNs: String(info.mtimeNs), ino: String(info.ino) }, builtAt: new Date().toISOString() };
      await writeFile(join(partial, "archive.json"), JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600, flag: "wx" });
      return manifest;
    },
  }, { ...(signal && { signal }), ...(onBuild && { onBuild }) });
  return { archive: image, root: manifest.root, cache, [Symbol.asyncDispose]: dispose };
}

type UseArchive = (archive: string, facts: { size: bigint; mtimeNs: bigint }, verify?: () => Promise<void>) => Promise<RootManifest>;

async function prepare(key: string, source: string, label: string,
  withArchive: (partial: string, use: UseArchive) => Promise<RootManifest>,
  { cacheDir, onBuild, signal, ...native }: PrepareRootOptions): Promise<PreparedRoot> {
  const { manifest, cache, ...lease } = await prepareEntry(cacheDir, key, {
    file: "root.img",
    read: cached,
    replaces: other => typeof other.source !== "string" && other.source.path === source,
    build(partial) {
      const started = performance.now();
      return withArchive(partial, async (archive, info, verify) => {
        const scan = await scanArchive(archive, signal);
        const size = imageSize(Number(info.size), scan.entries);
        const image = join(partial, "root.img");
        const file = await open(image, "wx", 0o600);
        try {
          await file.truncate(size.bytes);
          const build = await buildImage(archive, label, image, size.bytesPerInode, scan, { ...native, ...(signal && { signal }) });
          await verify?.();
          await file.sync();
          const built = await file.stat({ bigint: true });
          const manifest: RootManifest = { format: 1, architecture: build.receipt.architecture, filesystem: "ext2",
            source: { path: source, bytes: Number(info.size), mtimeNs: String(info.mtimeNs), sha256: scan.sha256, entries: scan.entries },
            image: { bytes: size.bytes, ino: String(built.ino), mtimeNs: String(built.mtimeNs) },
            builtWith: build.imageDigest, buildMs: Math.round(performance.now() - started), builtAt: new Date().toISOString() };
          await writeFile(join(partial, "root.json"), JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600, flag: "wx" });
          return manifest;
        } finally {
          await file.close();
        }
      });
    },
  }, { ...(signal && { signal }), ...(onBuild && { onBuild }) });
  return cache === "hit" ? { ...lease, sha256: manifest.source.sha256, cache }
    : { ...lease, sha256: manifest.source.sha256, cache, buildMs: manifest.buildMs };
}

const cacheContents = "Root images and container archives";

/** How one kind of cache entry is read, built and superseded. */
interface CacheRecipe<M> {
  /** The file in the entry that a lease keeps. */
  file: "root.img" | "root.tar";
  /** The manifest of a complete entry in the directory, or undefined when it holds none. */
  read(directory: string, info: BigIntStats): Promise<M | undefined>;
  /** Write a complete entry into an empty directory. */
  build(partial: string): Promise<M>;
  /** Whether another complete entry is an earlier version of this one, which publishing this one removes. */
  replaces(manifest: RootManifest | ArchiveManifest): boolean;
}

/**
 * The entry `key` under `cacheDir`, built under its build lock when no complete one exists. Concurrent callers,
 * in this process or another, share one build: the others wait for the lock and then find the entry.
 */
async function prepareEntry<M extends RootManifest | ArchiveManifest>(cacheDir: string, key: string, recipe: CacheRecipe<M>,
  { signal, onBuild }: Pick<PrepareRootOptions, "signal" | "onBuild">): Promise<RootImageLease & { manifest: M; cache: "hit" | "miss" }> {
  type Entry = RootImageLease & { manifest: M; cache: "hit" | "miss" };
  const directory = join(cacheDir, key);
  await mkdir(cacheDir, { recursive: true, mode: 0o700 });
  await requireDisk(cacheDir, cacheContents);
  await using pins = new AsyncDisposableStack();
  const deliver = (entry: Entry): Entry => {
    const lifetime = pins.move();
    return { ...entry, [Symbol.asyncDispose]: () => lifetime.disposeAsync() };
  };
  // A lease and a clean must take turns even on a cache hit. Otherwise a new hard
  // link could appear after the cleaner had checked the final link count.
  let lock: Disposable | undefined;
  while (!lock) {
    signal?.throwIfAborted();
    if (!ownedDirectory(await cacheStat(cacheDir)) ||
        await cacheStat(directory + ".build.lock") && !await cacheLockFile(cacheDir, key)) {
      throw new RootArchiveError(`Cannot verify the cache directory or build lock for ${directory}.`);
    }
    lock = await tryRootBuildLock(directory + ".build.lock");
    if (!lock) await sleep(200, undefined, { signal });
  }
  using held = lock;
  signal?.throwIfAborted();
  const info = await cacheEntryFile(directory, recipe.file);
  if (info) {
    const manifest = await recipe.read(directory, info);
    const pin = manifest && manifestKey(manifest) === key && await pinImage(join(directory, recipe.file), cacheDir, key, info);
    if (manifest && pin) {
      pins.use(pin);
      signal?.throwIfAborted();
      return deliver({ ...pin, manifest, cache: "hit" });
    }
  }
  onBuild?.();
  const partial = `${directory}.${process.pid}.${randomUUID()}.partial`;
  const metadata = recipe.file === "root.img" ? "root.json" : "archive.json";
  await mkdir(partial, { mode: 0o700 });
  const staging = await lstat(partial, { bigint: true });
  try {
    const manifest = await recipe.build(partial);
    if (!sameFile(fileAt(partial), staging)) throw new RootArchiveError(`Cache staging directory ${partial} was replaced.`);
    const built = await cacheEntryFile(partial, recipe.file);
    const pinned = built && await pinImage(join(partial, recipe.file), cacheDir, key, built);
    if (!pinned) throw new RootArchiveError(`Cannot lease the cache file ${join(partial, recipe.file)}.`);
    const pin = pins.use(pinned);
    signal?.throwIfAborted();
    // A miss may be a damaged entry or a symlink. Never recursively delete an
    // unverified directory to make room for the new build.
    const previous = await cacheStat(directory);
    if (previous) {
      if (!previous.isSymbolicLink() && (!ownedDirectory(previous) ||
          (await readdir(directory)).some(name => name !== recipe.file && name !== metadata))) {
        throw new RootArchiveError(`Cannot replace unrecognized files at ${directory}.`);
      }
      await rename(directory, `${directory}.${randomUUID()}.unverified`);
    }
    await rename(partial, directory);
    await sweep(cacheDir, key, recipe);
    signal?.throwIfAborted();
    return deliver({ ...pin, manifest, cache: "miss" });
  } finally {
    if (sameFile(fileAt(partial), staging)) {
      const children = readdirSync(partial);
      if (children.every(name => (name === recipe.file || name === metadata) && fileAt(join(partial, name))?.isFile())) {
        for (const name of children) unlinkSync(join(partial, name));
        rmdirSync(partial);
      }
    }
  }
}

function owned(info: BigIntStats) {
  return !process.getuid || info.uid === BigInt(process.getuid());
}

function ownedDirectory(info: BigIntStats | undefined): info is BigIntStats {
  return !!info && info.isDirectory() && owned(info) && !(info.mode & 0o022n);
}

const cacheKey = /^[0-9a-f]{64}$/;

// The builder keeps an empty SQLite lock file for each key, even between
// builds. A preview must never open SQLite or create a missing lock.
async function cacheLockFile(cache: string, key: string) {
  if (!cacheKey.test(key)) return;
  const parent = await cacheStat(cache);
  if (!ownedDirectory(parent)) return;
  const lock = await cacheFile(join(cache, key + ".build.lock"));
  if (lock && owned(lock) && lock.dev === parent.dev && lock.size === 0n && lock.nlink === 1n) return lock;
}

export interface CachedImage {
  kind: "roots" | "image-archives";
  key: string;
  bytes: number;
  built: number;
  pinned: boolean;
  inode: string;
  busy: boolean;
  path: string;
  revision: string;
}

function manifestKey(manifest: RootManifest | ArchiveManifest) {
  if ("file" in manifest) {
    if (!manifest.source.startsWith("docker:") || !manifest.platform.startsWith("linux/") ||
        !manifest.source.endsWith(" " + manifest.platform)) return;
    return containerKey(manifest.source, "archive");
  }
  const { source } = manifest;
  if (!Number.isSafeInteger(source.bytes) || source.bytes <= 0 ||
      !Number.isSafeInteger(source.entries) || source.entries <= 0 || !/^-?\d+$/.test(source.mtimeNs) ||
      manifest.image.bytes !== imageSize(source.bytes, source.entries).bytes) return;
  if (source.path.startsWith("docker:")) {
    return containerKey(source.path, "root");
  }
  if (source.path.startsWith("/")) return localRootKey(source.path, { size: BigInt(source.bytes), mtimeNs: BigInt(source.mtimeNs) });
}

function version(info: BigIntStats) {
  return `${info.dev}:${info.ino}:${info.ctimeNs}:${info.nlink}:${info.size}`;
}

async function inspectCachedImage(cache: string, kind: CachedImage["kind"], key: string) {
  const lock = await cacheLockFile(cache, key);
  if (!lock) return;
  const path = join(cache, key);
  const directory = await cacheStat(path);
  if (!ownedDirectory(directory) || directory.dev !== lock.dev) return;
  const archive = kind === "image-archives";
  const file = archive ? "root.tar" : "root.img";
  const metadata = archive ? "archive.json" : "root.json";
  const data = await cacheFile(join(path, file));
  const json = await cacheFile(join(path, metadata));
  if (!data || !json || data.dev !== directory.dev || json.dev !== directory.dev || !owned(data) || !owned(json) ||
      json.size > 65536n || json.nlink !== 1n) return;
  const names = await readdir(path);
  if (names.length !== 2 || !names.includes(file) || !names.includes(metadata)) return;
  const manifest = archive ? await cachedArchive(path, data) : await cached(path, data);
  if (!manifest || ("image" in manifest && !manifest.image.ino) || manifestKey(manifest) !== key) return;
  const built = Date.parse(manifest.builtAt);
  if (!Number.isFinite(built) || new Date(built).toISOString() !== manifest.builtAt) return;
  const revision = createHash("sha256").update([directory, lock, json, data].map(version).join("/")).digest("hex");
  const busy = !!(await cacheStat(path + ".build.lock-journal") || await cacheStat(path + ".build.lock-wal") ||
    await cacheStat(path + ".build.lock-shm"));
  const entry: CachedImage = { kind, key, path, built, revision, busy, pinned: data.nlink !== 1n,
    bytes: Number(directory.blocks + data.blocks + json.blocks) * 512, inode: `${data.dev}:${data.ino}` };
  return { entry, manifest, directory, lock, json, data, file, metadata };
}

type Inspected = NonNullable<Awaited<ReturnType<typeof inspectCachedImage>>>;

// The caller holds this key's lock. Recheck identities right at unlink and
// remove only the two files we inspected. A new child is never ours to unlink.
function unlinkEntry({ entry: { path }, directory, lock, data, json, file, metadata }: Inspected) {
  const unchanged = (name: string, expected: BigIntStats) => {
    const current = fileAt(name);
    return current && version(current) === version(expected);
  };
  if (!unchanged(path, directory) || !unchanged(path + ".build.lock", lock) ||
      !unchanged(join(path, file), data) || !unchanged(join(path, metadata), json)) return false;
  unlinkSync(join(path, file));
  unlinkSync(join(path, metadata));
  rmdirSync(path);
  return true;
}

function disappeared(error: unknown) {
  if (!missing(error)) throw error;
}

/** Superseding a version may retire its published path while consumers hold
 * private links. Do not touch an unknown link, a busy key or a partial tree. */
async function sweep<M>(cache: string, key: string, recipe: CacheRecipe<M>) {
  const kind = recipe.file === "root.img" ? "roots" : "image-archives";
  const names = await readdir(cache);
  for (const other of names) {
    if (other === key || !cacheKey.test(other)) continue;
    const prior = await inspectCachedImage(cache, kind, other).catch(disappeared);
    if (!prior || prior.entry.busy || !recipe.replaces(prior.manifest) && !prior.entry.pinned) continue;
    using lock = await tryRootBuildLock(prior.entry.path + ".build.lock");
    if (!lock) continue;
    const current = await inspectCachedImage(cache, kind, other).catch(disappeared);
    if (!current || current.entry.revision !== prior.entry.revision) continue;
    let links = 1n;
    if (current.entry.pinned) {
      for (const name of names) {
        const pin = /^([a-f0-9]{64})\.([1-9]\d{0,9})\.[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.pin$/.exec(name);
        if (!pin || pin[1] !== other) continue;
        const directory = join(cache, name), file = join(directory, recipe.file);
        const owner = await cacheStat(directory);
        if (!owner?.isDirectory() || !sameFile(await cacheEntryFile(directory, recipe.file), current.data) ||
            (await readdir(directory).catch(disappeared))?.length !== 1) continue;
        if (alive(Number(pin[2]))) links++;
        else await releasePin(directory, owner, file, current.data);
      }
    }
    if (!recipe.replaces(current.manifest)) continue;
    const data = await cacheEntryFile(current.entry.path, recipe.file);
    if (data && sameFile(data, current.data) && data.nlink === links) unlinkEntry({ ...current, data });
  }
}

export async function cachedImages(home: string) {
  const images: CachedImage[] = [];
  const seen = new Set<string>();
  if (!(await cacheStat(home))?.isDirectory()) return images;
  for (const kind of ["roots", "image-archives"] as const) {
    const cache = join(home, kind);
    if (!ownedDirectory(await cacheStat(cache))) continue;
    const names = await readdir(cache).catch(disappeared);
    for (const key of names ?? []) {
      const inspected = await inspectCachedImage(cache, kind, key).catch(disappeared);
      if (!inspected) continue;
      const { entry, data } = inspected;
      if (seen.has(entry.inode)) entry.bytes -= Number(data.blocks) * 512;
      seen.add(entry.inode);
      images.push(entry);
    }
  }
  return images;
}

export async function removeCachedImage(home: string, entry: CachedImage) {
  const { kind, key } = entry;
  if (kind !== "roots" && kind !== "image-archives" || entry.pinned || entry.busy || !(await cacheStat(home))?.isDirectory()) return false;
  const cache = join(home, kind);
  const matches = (current: Inspected) => !current.entry.pinned &&
    current.entry.revision === entry.revision && current.entry.inode === entry.inode && current.entry.built === entry.built;
  const prior = await inspectCachedImage(cache, kind, key).catch(disappeared);
  if (!prior || prior.entry.busy || !matches(prior)) return false;
  using lock = await tryRootBuildLock(prior.entry.path + ".build.lock");
  if (!lock) return false;
  const current = await inspectCachedImage(cache, kind, key).catch(disappeared);
  return !!current && matches(current) && unlinkEntry(current);
}
