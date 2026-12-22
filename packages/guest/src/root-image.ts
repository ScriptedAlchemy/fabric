import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream, lstatSync, rmdirSync, unlinkSync } from "node:fs";
import { link, lstat, mkdir, open, readdir, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import type { BigIntStats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { basename, dirname, join, posix } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { decodeJsonText, guestRootBuilder, parseGuestRoot, parseSha256 } from "@fabric/contract";
import type { GuestRoot } from "@fabric/contract";
import { field, isRecord } from "@fabric/contract/wire";
import { runNativeJob } from "./native-job.ts";
import type { RunNativeJobOptions } from "./native-job.ts";
import { DiskBackingError, requireDisk } from "./disk-backing.ts";
import { tryRootBuildLock } from "./root-build-lock.ts";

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
  source: { path: string; bytes: number; mtimeNs: string; version?: string; sha256: string; entries: number };
  image: { bytes: number; ino: string; mtimeNs: string };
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

export const block = 512;
const imageBlock = 4096;
const inodeBytes = 256;
const compressed: [magic: number[], name: string][] = [[[0x1f, 0x8b], "gzip"], [[0x42, 0x5a, 0x68], "bzip2"],
  [[0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00], "xz"], [[0x28, 0xb5, 0x2f, 0xfd], "zstd"]];

export function text(header: Buffer, start: number, length: number) {
  const end = header.indexOf(0, start);
  return header.toString("latin1", start, end === -1 || end > start + length ? start + length : end);
}

/** A tar number is octal text, or base-256 when the first byte has its high bit set. */
export function number(header: Buffer, start: number, length: number) {
  if (header[start]! & 0x80) {
    let value = header[start]! & 0x7f;
    for (let index = start + 1; index < start + length; index++) value = value * 256 + header[index]!;
    return value;
  }
  const value = Number.parseInt(text(header, start, length).trim() || "0", 8);
  return Number.isNaN(value) ? -1 : value;
}

export function checksumMatches(header: Buffer) {
  let sum = 8 * 32;
  for (let index = 0; index < block; index++) if (index < 148 || index >= 156) sum += header[index]!;
  return sum === number(header, 148, 8);
}

/** The records of a pax extended header: `LENGTH KEY=VALUE\n`, where LENGTH counts the whole record. */
export function paxRecords(data: Buffer) {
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

/** The header fields of a tar, for code that reads one for another purpose. */
export { checksumMatches as tarChecksumMatches, number as tarNumber, paxRecords, text as tarText };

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
export async function composeWorkspaceArchive(base: string, workspace: string, output: string | FileHandle, signal: AbortSignal) {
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
  // Write the stream through the reservation itself. A second stream owning the
  // same handle can keep disposal waiting on its own close event.
  if (typeof output === "string") await writeFile(output, entries(), { flag: "wx", mode: 0o600, signal });
  else await output.writeFile(entries(), { signal });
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

export async function normalizeContainerArchive(archive: string, workingDir?: string, signal?: AbortSignal, reserved?: FileHandle) {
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
  const file = reserved ?? await open(archive, "r+");
  try {
    for (const [offset, header] of headers) {
      signal?.throwIfAborted();
      const { bytesWritten } = await file.write(header, 0, block, offset);
      if (bytesWritten !== block) throw new RootArchiveError(`Could not normalize Docker's exported archive ${archive}.`);
    }
  } finally {
    if (!reserved) await file.close();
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

function localRootKey(source: string, info: { size: bigint; mtimeNs: bigint }, stamp: string) {
  const hash = createHash("sha256").update(`fabric-root-1\0${source}\0${info.size}\0${info.mtimeNs}`);
  hash.update(`\0${stamp}`);
  return hash.digest("hex");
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

/** Lease a complete local build when its source is still the same path, file identity, size, link count and timestamps. */
export async function cachedRootSource(archive: string, cacheDir: string) {
  const source = await realpath(archive);
  const info = await stat(source, { bigint: true });
  if (!info.isFile()) return;
  const key = localRootKey(source, info, version(info));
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
      manifest.source.mtimeNs !== String(info.mtimeNs) || manifest.source.version !== version(info)) return;
  const root = parseGuestRoot({ sha256: manifest.source.sha256, archiveBytes: manifest.source.bytes, imageBytes: manifest.image.bytes });
  if (!root.ok) return;
  const builder = rootBuilderIdentity(manifest.builtWith);
  if (facts.nlink > 1n) await reapHitPins(cacheDir, "roots", key);
  const pin = await pinImage(join(directory, "root.img"), cacheDir, key, facts);
  if (pin) return { ...pin, root: root.value, builder };
}

function unreadableArchive(archive: string, error: unknown) {
  return new RootArchiveError(`Cannot read the root archive ${archive}: ${String(field(error, "code") ?? error)}`);
}

/**
 * Inspect the archive before placement so a provider can reserve the exact staging footprint. With `digestDir`, the
 * result is kept for the archive's real path, file identity, link count, size and timestamps, and a later call for the
 * same version returns it without reading the archive. Any other version, such as a replaced or rewritten file, is read again.
 */
export async function inspectRootArchive(path: string, signal?: AbortSignal, digestDir?: string) {
  const unreadable = (error: unknown) => unreadableArchive(path, error);
  const source = await realpath(path).catch(error => { throw unreadable(error); });
  const info = await stat(source, { bigint: true }).catch(error => { throw unreadable(error); });
  if (!info.isFile()) throw new RootArchiveError(`${path} is not a regular file. A root is an uncompressed tar archive.`);
  const record = digestDir === undefined ? undefined : join(digestDir, `${createHash("sha256").update(source).digest("hex")}.json`);
  const known = record === undefined ? undefined : await recordedDigest(record, source, info);
  if (known) return known;
  const scan = await scanArchive(source, signal);
  const current = await stat(source, { bigint: true });
  if (!unchanged(current, info) || current.mtimeNs !== info.mtimeNs) {
    throw new RootArchiveError(`${path} changed while inspecting its root archive.`);
  }
  const archiveBytes = Number(info.size);
  const root = parseGuestRoot({ sha256: scan.sha256, archiveBytes, imageBytes: imageSize(archiveBytes, scan.entries).bytes });
  if (!root.ok) throw new RootArchiveError(`${path}: ${root.error.message}`);
  // The record only saves a later read, so a home that cannot hold it costs nothing but that read.
  if (record !== undefined) await recordDigest(record, { format: 1, path: source, version: version(info), mtimeNs: String(info.mtimeNs), root: root.value }).catch(() => {});
  return root.value;
}

async function recordedDigest(record: string, source: string, info: BigIntStats) {
  let bytes: Buffer;
  try {
    await using file = await open(record, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const facts = await file.stat({ bigint: true });
    if (!facts.isFile() || !owned(facts) || facts.size > 4096n) return;
    bytes = await file.readFile();
  } catch (error) {
    if (missing(error) || field(error, "code") === "ELOOP") return;
    throw error;
  }
  const value = decodeJsonText(bytes.toString("utf8"));
  if (!value.ok || !isRecord(value.value)) return;
  const { format, path, version: recorded, mtimeNs } = value.value;
  if (format !== 1 || path !== source || recorded !== version(info) || mtimeNs !== String(info.mtimeNs)) return;
  const root = parseGuestRoot(value.value.root);
  return root.ok && root.value.archiveBytes === Number(info.size) ? root.value : undefined;
}

async function recordDigest(record: string, value: { format: 1; path: string; version: string; mtimeNs: string; root: GuestRoot }) {
  const directory = dirname(record);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const staged = join(directory, `.${randomUUID()}.partial`);
  try {
    await writeFile(staged, JSON.stringify(value) + "\n", { flag: "wx", mode: 0o600 });
    await rename(staged, record);
  } catch (error) {
    await unlink(staged).catch(() => {});
    throw error;
  }
}

/** What a provider needs to know of an archive before it stages it. */
export function archiveRoot(sha256: string, archiveBytes: number, entries: number): GuestRoot {
  const root = parseGuestRoot({ sha256, archiveBytes, imageBytes: imageSize(archiveBytes, entries).bytes });
  if (!root.ok) throw new RootArchiveError(root.error.message);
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
  if (typeof image.ino !== "string" || typeof image.mtimeNs !== "string") return;
  return { format: 1, architecture: value.architecture, filesystem: "ext2", builtWith: value.builtWith, buildMs: value.buildMs,
    builtAt: value.builtAt, image: { bytes: image.bytes, ino: image.ino, mtimeNs: image.mtimeNs },
    source: { path: source.path, bytes: source.bytes, mtimeNs: source.mtimeNs,
      ...(typeof source.version === "string" && { version: source.version }), sha256: source.sha256, entries: source.entries } };
}

async function cacheEntryFile(directory: string, file: string) {
  const entry = await cacheStat(directory);
  if (!entry?.isDirectory()) return;
  const info = await cacheFile(join(directory, file));
  if (info?.dev === entry.dev) return info;
}

/** The decoded JSON of a small metadata file on the same device as the entry. */
async function entryMetadata(directory: string, name: string, info: BigIntStats, expected?: BigIntStats) {
  try {
    const path = join(directory, name);
    const metadata = expected ?? await cacheFile(path);
    if (metadata?.dev !== info.dev || metadata.size > 65536n) return;
    await using file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!unchanged(await file.stat({ bigint: true }), metadata)) return;
    const bytes = Buffer.alloc(Number(metadata.size));
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== bytes.length || !unchanged(fileAt(path), metadata)) return;
    const decoded = decodeJsonText(bytes.toString("utf8"));
    return decoded.ok ? decoded.value : undefined;
  } catch (error) {
    if (missing(error) || field(error, "code") === "ELOOP") return undefined;
    throw error;
  }
}

/** The manifest of a complete cache entry, or undefined when the directory holds none. */
async function cached(directory: string, info: BigIntStats) {
  return rootAt(await entryMetadata(directory, "root.json", info), info);
}

function rootAt(value: unknown, info: BigIntStats) {
  const manifest = manifestAt(value);
  if (!manifest || Number(info.size) !== manifest.image.bytes || !parseSha256(manifest.builtWith).ok ||
      !parseSha256(manifest.source.sha256).ok) return;
  if (manifest.image.ino !== String(info.ino) || manifest.image.mtimeNs !== String(info.mtimeNs)) return;
  return manifest;
}

/**
 * The read-only root image for an uncompressed root filesystem tar, built on first use and kept
 * under `cacheDir`. A later call for the same path, file identity, size, link count and timestamps returns the image without
 * reading the archive. Dispose the returned lease after every consumer has finished using its image.
 */
export async function prepareRoot(archive: string, options: PrepareRootOptions): Promise<PreparedRoot> {
  const unreadable = (error: unknown) => unreadableArchive(archive, error);
  const source = await realpath(archive).catch(error => { throw unreadable(error); });
  const facts = () => stat(source, { bigint: true }).catch(error => { throw unreadable(error); });
  const info = await facts();
  if (!info.isFile()) throw new RootArchiveError(`${archive} is not a regular file. A root is an uncompressed tar archive.`);
  return prepare(localRootKey(source, info, version(info)), source, archive, false, (_partial, _files, use) =>
    use(source, info, async () => {
      const now = await facts();
      if (!unchanged(now, info) || now.mtimeNs !== info.mtimeNs) throw new RootArchiveError(`${archive} changed while its root image was being built.`);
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
  exportArchive: ExportArchive, options: PrepareRootOptions): Promise<PreparedRoot> {
  const source = containerSource(identity, platform);
  const key = containerKey(source, "root");
  return prepare(key, source, reference, true, async (partial, files, use) => {
    const archive = join(partial, "root.tar");
    const info = await exportStagedArchive(archive, files, exportArchive);
    const manifest = await use(archive, info);
    removeStagedFile(archive, info);
    return manifest;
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
  return archiveAt(await entryMetadata(directory, "archive.json", info), info);
}

function archiveAt(value: unknown, info: BigIntStats): ArchiveManifest | undefined {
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

type ExportArchive = (path: string, file: FileHandle) => Promise<void>;

async function exportStagedArchive(path: string, files: StagedFiles, exportArchive: ExportArchive) {
  const file = files.get("root.tar")!;
  try { await exportArchive(path, file); }
  catch (error) {
    if (field(error, "code") === "EEXIST" && (field(error, "path") === path || field(error, "dest") === path) &&
        sameFile(fileAt(path), await file.stat({ bigint: true }))) {
      throw new RootArchiveError(`The exported archive ${path} must be a private regular file and use its reserved output.`);
    }
    throw error;
  }
  const info = await exportedArchive(path);
  if (artifactIdentity(info) !== artifactIdentity(await file.stat({ bigint: true }))) {
    throw new RootArchiveError(`The exported archive ${path} replaced its reserved output.`);
  }
  return info;
}

/**
 * The exported filesystem of an immutable container image for one platform, and the root it describes, kept under
 * `cacheDir`. A later call for the same image ID and platform exports and reads nothing. It needs no native VM: a
 * fleet provider builds the root image. A missing or damaged entry is exported again, and publishing an entry
 * removes the one an earlier image ID left for the same reference and platform.
 */
export async function prepareContainerArchive(identity: string, platform: ContainerPlatform, reference: string,
  exportArchive: ExportArchive, { cacheDir, signal, onBuild }: Pick<PrepareRootOptions, "cacheDir" | "signal" | "onBuild">,
): Promise<PreparedArchive> {
  const source = containerSource(identity, platform);
  const key = containerKey(source, "archive");
  const { image, manifest, cache, [Symbol.asyncDispose]: dispose } = await prepareEntry(cacheDir, key, {
    file: "root.tar",
    staging: ["root.tar", "archive.json"],
    read: cachedArchive,
    replaces: other => "reference" in other && other.reference === reference && other.platform === platform,
    async build(partial, files) {
      const archive = join(partial, "root.tar");
      const info = await exportStagedArchive(archive, files, exportArchive);
      const scan = await scanArchive(archive, signal);
      const archiveBytes = Number(info.size);
      const root = parseGuestRoot({ sha256: scan.sha256, archiveBytes, imageBytes: imageSize(archiveBytes, scan.entries).bytes });
      if (!root.ok) throw new RootArchiveError(`The exported filesystem of ${reference}: ${root.error.message}`);
      // Every run that reuses the archive reads it. None may change it.
      await files.get("root.tar")!.chmod(0o400);
      const manifest: ArchiveManifest = { format: 1, source, reference, platform, root: root.value,
        file: { bytes: archiveBytes, mtimeNs: String(info.mtimeNs), ino: String(info.ino) },
        builtAt: new Date().toISOString() };
      return manifest;
    },
  }, { ...(signal && { signal }), ...(onBuild && { onBuild }) });
  return { archive: image, root: manifest.root, cache, [Symbol.asyncDispose]: dispose };
}

type UseArchive = (archive: string, facts: BigIntStats, verify?: () => Promise<void>) => Promise<RootManifest>;

async function prepare(key: string, source: string, label: string,
  container: boolean, withArchive: (partial: string, files: StagedFiles, use: UseArchive) => Promise<RootManifest>,
  { cacheDir, onBuild, signal, ...native }: PrepareRootOptions): Promise<PreparedRoot> {
  const { manifest, cache, ...lease } = await prepareEntry(cacheDir, key, {
    file: "root.img",
    staging: container ? ["root.img", "root.json", "root.tar"] : ["root.img", "root.json"],
    read: cached,
    replaces: other => typeof other.source !== "string" && other.source.path === source,
    build(partial, files) {
      const started = performance.now();
      return withArchive(partial, files, async (archive, info, verify) => {
        const scan = await scanArchive(archive, signal);
        const size = imageSize(Number(info.size), scan.entries);
        const image = join(partial, "root.img");
        const file = files.get("root.img")!;
        await file.truncate(size.bytes);
        const build = await buildImage(archive, label, image, size.bytesPerInode, scan, { ...native, ...(signal && { signal }) });
        await verify?.();
        await file.sync();
        const built = await file.stat({ bigint: true });
        const manifest: RootManifest = { format: 1, architecture: build.receipt.architecture, filesystem: "ext2",
          source: { path: source, bytes: Number(info.size), mtimeNs: String(info.mtimeNs),
            ...(!container && { version: version(info) }), sha256: scan.sha256, entries: scan.entries },
          image: { bytes: size.bytes, ino: String(built.ino), mtimeNs: String(built.mtimeNs) },
          builtWith: build.imageDigest, buildMs: Math.round(performance.now() - started), builtAt: new Date().toISOString() };
        return manifest;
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
  staging: readonly string[];
  /** The manifest of a complete entry in the directory, or undefined when it holds none. */
  read(directory: string, info: BigIntStats): Promise<M | undefined>;
  /** Fill the exclusively reserved files for this entry. */
  build(partial: string, files: StagedFiles): Promise<M>;
  /** Whether another complete entry is an earlier version of this one, which publishing this one removes. */
  replaces(manifest: RootManifest | ArchiveManifest): boolean;
}

type StagedFiles = Map<string, FileHandle>;
const stagingProof = ".fabric-staging.json";

function artifactIdentity(info: BigIntStats) {
  return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
}

function ownershipProof(directory: BigIntStats, lock: BigIntStats, files: Map<string, BigIntStats>) {
  return { directory: artifactIdentity(directory), lock: artifactIdentity(lock),
    files: Object.fromEntries([...files].map(([name, info]) => [name, artifactIdentity(info)])) };
}

function removeStagedFile(path: string, info: BigIntStats | undefined) {
  if (info && reservedFile(fileAt(path), info)) unlinkSync(path);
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
  const lockFile = await cacheLockFile(cacheDir, key);
  if (!lockFile) throw new RootArchiveError(`Cannot verify the build lock for ${directory}.`);
  const kind = recipe.file === "root.img" ? "roots" : "image-archives";
  const names = await readdir(cacheDir);
  await reapStaging(cacheDir, kind, key, names, lockFile);
  const info = await cacheEntryFile(directory, recipe.file);
  if (info) {
    const manifest = await recipe.read(directory, info);
    if (manifest && manifestKey(manifest) === key) {
      if (info.nlink > 1n) await reapHitPins(cacheDir, kind, key, names);
      const pin = await pinImage(join(directory, recipe.file), cacheDir, key, info);
      if (pin) {
        pins.use(pin);
        signal?.throwIfAborted();
        return deliver({ ...pin, manifest, cache: "hit" });
      }
    }
  }
  onBuild?.();
  const partial = `${directory}.${process.pid}.${randomUUID()}.partial`;
  const metadata = recipe.file === "root.img" ? "root.json" : "archive.json";
  await mkdir(partial, { mode: 0o700 });
  const staging = await lstat(partial, { bigint: true });
  const files: StagedFiles = new Map();
  const reserved = new Map<string, BigIntStats>();
  await using handles = new AsyncDisposableStack();
  try {
    for (const name of [stagingProof, ...recipe.staging]) {
      const file = handles.use(await open(join(partial, name), "wx", 0o600));
      files.set(name, file);
      reserved.set(name, await file.stat({ bigint: true }));
    }
    await files.get(stagingProof)!.writeFile(JSON.stringify(ownershipProof(staging, lockFile, reserved)));
    const manifest = await recipe.build(partial, files);
    if (artifactIdentity(staging) !== artifactIdentity(await lstat(partial, { bigint: true }))) {
      throw new RootArchiveError(`Cache staging directory ${partial} was replaced.`);
    }
    // Some exporters copy file timestamps onto the open inode. Keep the
    // original identity for recovery during export, then record the final one.
    for (const [name, file] of files) reserved.set(name, await file.stat({ bigint: true }));
    const expectedNames = [stagingProof, recipe.file, metadata];
    const actualNames = await readdir(partial);
    if (actualNames.length !== expectedNames.length || expectedNames.some(name => !actualNames.includes(name) ||
        !reservedFile(fileAt(join(partial, name)), reserved.get(name)!))) {
      throw new RootArchiveError(`Cannot verify staged cache files at ${partial}.`);
    }
    const proof = files.get(stagingProof)!;
    await proof.truncate();
    await proof.write(JSON.stringify(ownershipProof(staging, lockFile, reserved)), 0, "utf8");
    const published = new Map([[recipe.file, reserved.get(recipe.file)!], [metadata, reserved.get(metadata)!]]);
    await files.get(metadata)!.writeFile(JSON.stringify({ ...manifest, ownership: ownershipProof(staging, lockFile, published) }, null, 2) + "\n");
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
    // A killed publisher can leave the staging marker in an otherwise complete entry.
    await rename(partial, directory);
    removeStagedFile(join(directory, stagingProof), reserved.get(stagingProof));
    await sweep(cacheDir, key, recipe);
    signal?.throwIfAborted();
    return deliver({ ...pin, manifest, cache: "miss" });
  } finally {
    if (sameFile(fileAt(partial), staging)) {
      await pins.disposeAsync();
      const children = await readdir(partial);
      if (children.every(name => reserved.has(name) && reservedFile(fileAt(join(partial, name)), reserved.get(name)!))) {
        for (const name of children) removeStagedFile(join(partial, name), reserved.get(name));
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

function reservedFile(info: BigIntStats | undefined, expected: BigIntStats) {
  return !!info?.isFile() && owned(info) && info.nlink === 1n && artifactIdentity(info) === artifactIdentity(expected);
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

/** The directories of a Fabric home that hold cache entries. */
const cacheKinds = ["roots", "image-archives", "group-archives"] as const;

export interface CachedImage {
  kind: typeof cacheKinds[number];
  key: string;
  bytes: number;
  built: number;
  pinned: boolean;
  inode: string;
  busy: boolean;
  path: string;
  revision: string;
  artifact?: "partial" | "unverified";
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
  if (source.path.startsWith("/") && source.version) return localRootKey(source.path, { size: BigInt(source.bytes), mtimeNs: BigInt(source.mtimeNs) }, source.version);
}

function version(info: BigIntStats) {
  return `${artifactIdentity(info)}:${info.ctimeNs}:${info.nlink}:${info.size}`;
}

const processArtifact = /^([a-f0-9]{64})\.([1-9]\d{0,9})\.[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.(pin|partial)$/;
const quarantined = /^([a-f0-9]{64})\.[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.unverified$/;

function abandoned(pid: number) {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fff_ffff) return false;
  try { process.kill(pid, 0); }
  catch (error) { return field(error, "code") === "ESRCH"; }
  return false;
}

/** Only the exact cache inode in an owned pin directory proves this is a lease. */
async function imagePins(cache: string, key: string, names: string[], file: string, data: BigIntStats) {
  const pins = [];
  if (data.nlink > 1n) {
    for (const name of names) {
      const match = processArtifact.exec(name);
      if (match?.[1] !== key || match[3] !== "pin") continue;
      const path = join(cache, name);
      const directory = await cacheStat(path);
      if (!ownedDirectory(directory) || directory.dev !== data.dev) continue;
      const link = await cacheFile(join(path, file));
      if (!link || !owned(link) || !unchanged(link, data)) continue;
      const children = await readdir(path);
      if (children.length !== 1 || children[0] !== file) continue;
      pins.push({ path, directory, dead: abandoned(Number(match[2])) });
    }
  }
  return pins;
}

type ImagePin = Awaited<ReturnType<typeof imagePins>>[number];

function reapPins(pins: ImagePin[], file: string, data: BigIntStats) {
  for (const { path, directory, dead } of pins) {
    if (!dead) continue;
    const pinned = join(path, file);
    if (unchanged(fileAt(path), directory) && sameFile(fileAt(pinned), data)) {
      unlinkSync(pinned);
      rmdirSync(path);
    }
  }
}

function unchanged(current: BigIntStats | undefined, expected: BigIntStats) {
  return !!current && version(current) === version(expected);
}

function hasOwnership(proof: unknown, directory: BigIntStats, lock: BigIntStats, files: Map<string, BigIntStats>) {
  return isRecord(proof) && proof.directory === artifactIdentity(directory) && proof.lock === artifactIdentity(lock) &&
    isRecord(proof.files) && [...files].every(([name, info]) => field(proof.files, name) === artifactIdentity(info));
}

async function cacheBusy(path: string) {
  return !!(await cacheStat(path + ".build.lock-journal") || await cacheStat(path + ".build.lock-wal") ||
    await cacheStat(path + ".build.lock-shm"));
}

async function inspectCachedImage(cache: string, kind: CachedImage["kind"], name: string, names: string[], locked?: BigIntStats,
  report?: (path: string) => void) {
  const partial = processArtifact.exec(name);
  const quarantine = quarantined.exec(name);
  const artifact = partial?.[3] === "partial" ? "partial" : quarantine ? "unverified" : undefined;
  if (!artifact && !cacheKey.test(name)) return;
  if (artifact === "partial" && !abandoned(Number(partial?.[2]))) return;
  const key = partial?.[1] ?? quarantine?.[1] ?? name;
  const path = join(cache, name), keyPath = join(cache, key);
  const lock = await cacheLockFile(cache, key);
  const directory = await cacheStat(path);
  if (!directory) return;
  const unverified = (where = path): undefined => { if (artifact) report?.(where); };
  if (!lock || locked && !sameFile(locked, lock) || !ownedDirectory(directory) || directory.dev !== lock.dev) return unverified();
  const archive = kind !== "roots";
  const file = archive ? "root.tar" : "root.img";
  const metadata = archive ? "archive.json" : "root.json";
  const children = await readdir(path);
  const allowed = artifact === "partial" && !archive ? [file, metadata, stagingProof, "root.tar"] : [file, metadata, stagingProof];
  if (children.some(child => !allowed.includes(child))) return unverified();
  const files = new Map<string, BigIntStats>();
  for (const child of children) {
    const info = await cacheFile(join(path, child));
    if (!info || !owned(info) || info.dev !== directory.dev || child !== file && info.nlink !== 1n) return unverified();
    files.set(child, info);
  }
  const json = files.get(metadata), marker = files.get(stagingProof);
  const data = files.get(file);
  const markerProof = marker && await entryMetadata(path, stagingProof, directory, marker);
  const raw = artifact !== "partial" && json ? await entryMetadata(path, metadata, directory, json) : undefined;
  const manifest = !artifact && data ? (archive ? archiveAt(raw, data) : rootAt(raw, data)) : undefined;
  if (artifact === "partial") {
    if (!marker || !hasOwnership(markerProof, directory, lock, files)) return unverified();
  } else if (artifact) {
    const published = new Map(files);
    published.delete(stagingProof);
    if (!json || !hasOwnership(field(raw, "ownership"), directory, lock, published) ||
        marker && !hasOwnership(markerProof, directory, lock, files)) return unverified();
  } else if (!data || !json || !manifest || manifestKey(manifest) !== key ||
      marker && !hasOwnership(markerProof, directory, lock, files)) return;
  const built = artifact ? Number(directory.mtimeMs) : Date.parse(manifest!.builtAt);
  if (!Number.isFinite(built) || !artifact && new Date(built).toISOString() !== manifest!.builtAt) return;
  const pins = data ? await imagePins(cache, key, names, file, data) : [];
  const dead = pins.filter(pin => pin.dead);
  const revision = createHash("sha256").update([directory, lock, ...files.values(), ...dead.map(pin => pin.directory)].map(version).join("/")).digest("hex");
  // SQLite may leave a journal when its owner is killed. The mutating path
  // still acquires the lock and revalidates before acting on this evidence.
  const busy = !locked && !artifact && !dead.length && await cacheBusy(keyPath);
  const pinned = !!data && data.nlink !== 1n + BigInt(dead.length);
  const blocks = [directory, ...files.values(), ...dead.map(pin => pin.directory)].reduce((sum, info) => sum + info.blocks, 0n);
  const entry: CachedImage = { kind, key, path, built, revision, busy, pinned, ...(artifact && { artifact }),
    bytes: Number(blocks) * 512, inode: inodeOf(data ?? directory) };
  return { entry, manifest, directory, lock, files, data, file, pins, keyPath };
}

function inodeOf(info: BigIntStats) {
  return `${info.dev}:${info.ino}`;
}

type Inspected = NonNullable<Awaited<ReturnType<typeof inspectCachedImage>>>;

/** The caller holds the key lock. Delete only the directory and files still matching the inventory. */
function unlinkEntry({ entry: { path }, directory, keyPath, lock, files, data, file, pins }: Inspected) {
  if (!unchanged(fileAt(path), directory) || !unchanged(fileAt(keyPath + ".build.lock"), lock) ||
      [...files].some(([name, info]) => !unchanged(fileAt(join(path, name)), info))) return false;
  if (data) {
    reapPins(pins, file, data);
    const current = fileAt(join(path, file));
    if (current?.nlink !== 1n || !sameFile(current, data)) return false;
  }
  for (const name of files.keys()) unlinkSync(join(path, name));
  rmdirSync(path);
  return true;
}

function skipUnreadable(error: unknown, path: string, report?: (path: string) => void) {
  if (missing(error)) return undefined;
  const code = field(error, "code");
  if (typeof code !== "string" || !/^E[A-Z0-9]+$/.test(code) && code !== "ERR_SQLITE_ERROR") throw error;
  const unreadable = field(error, "path");
  report?.(typeof unreadable === "string" ? unreadable : path);
}

async function reapHitPins(cache: string, kind: CachedImage["kind"], key: string, names?: string[]) {
  try {
    const current = await inspectCachedImage(cache, kind, key, names ?? await readdir(cache));
    if (current?.data && unchanged(fileAt(join(current.entry.path, current.file)), current.data)) {
      reapPins(current.pins, current.file, current.data);
    }
  } catch (error) { skipUnreadable(error, join(cache, key)); }
}

async function reapStaging(cache: string, kind: CachedImage["kind"], key: string, names: string[], lock: BigIntStats) {
  for (const name of names) {
    if (!name.startsWith(key + ".")) continue;
    try {
      const current = await inspectCachedImage(cache, kind, name, names, lock);
      if (current && !current.entry.pinned) unlinkEntry(current);
    } catch (error) { skipUnreadable(error, join(cache, name)); }
  }
}

/** A superseded version's live Fabric leases keep working through their own links. */
async function sweep<M>(cache: string, key: string, recipe: CacheRecipe<M>) {
  const kind = recipe.file === "root.img" ? "roots" : "image-archives";
  const names = await readdir(cache);
  for (const other of names) {
    if (other === key || !cacheKey.test(other)) continue;
    try {
      const prior = await inspectCachedImage(cache, kind, other, names);
      if (!prior?.manifest || prior.entry.busy || !recipe.replaces(prior.manifest) && !prior.pins.some(pin => pin.dead)) continue;
      using lock = await tryRootBuildLock(prior.keyPath + ".build.lock");
      if (!lock) continue;
      const current = await inspectCachedImage(cache, kind, other, await readdir(cache), prior.lock);
      if (!current?.manifest || current.entry.revision !== prior.entry.revision) continue;
      if (recipe.replaces(current.manifest)) unlinkEntry(current);
      else if (current.data) reapPins(current.pins, current.file, current.data);
    } catch (error) { skipUnreadable(error, join(cache, other)); }
  }
}

export async function cachedImages(home: string, onUnreadable?: (path: string) => void) {
  const images: CachedImage[] = [];
  const seen = new Set<string>();
  if (!(await cacheStat(home).catch(error => skipUnreadable(error, home, onUnreadable)))?.isDirectory()) return images;
  for (const kind of cacheKinds) {
    const cache = join(home, kind);
    if (!ownedDirectory(await cacheStat(cache).catch(error => skipUnreadable(error, cache, onUnreadable)))) continue;
    const names = await readdir(cache).catch(error => skipUnreadable(error, cache, onUnreadable));
    if (!names) continue;
    for (const name of names) {
      const inspected = await inspectCachedImage(cache, kind, name, names, undefined, onUnreadable)
        .catch(error => skipUnreadable(error, join(cache, name), onUnreadable));
      if (!inspected) continue;
      const { entry, data } = inspected;
      if (data && seen.has(entry.inode)) entry.bytes -= Number(data.blocks) * 512;
      seen.add(entry.inode);
      images.push(entry);
    }
  }
  return images;
}

export async function removeCachedImage(home: string, entry: CachedImage) {
  const { kind, key } = entry;
  if (!cacheKinds.includes(kind) || entry.pinned || entry.busy) return false;
  const cache = join(home, kind), name = basename(entry.path);
  try {
    if (!(await cacheStat(home))?.isDirectory() || !ownedDirectory(await cacheStat(cache)) || entry.path !== join(cache, name)) return false;
    const matches = (current: Inspected | undefined): current is Inspected => !!current && !current.entry.pinned &&
      current.entry.key === key && current.entry.artifact === entry.artifact && current.entry.revision === entry.revision &&
      current.entry.inode === entry.inode && current.entry.built === entry.built;
    const prior = await inspectCachedImage(cache, kind, name, await readdir(cache));
    if (!matches(prior) || prior.entry.busy) return false;
    using lock = await tryRootBuildLock(prior.keyPath + ".build.lock");
    if (!lock) return false;
    const current = await inspectCachedImage(cache, kind, name, await readdir(cache), prior.lock);
    return matches(current) && unlinkEntry(current);
  } catch (error) {
    skipUnreadable(error, entry.path);
    return false;
  }
}
