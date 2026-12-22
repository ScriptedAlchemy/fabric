import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { pipeline } from "node:stream";
import { createGunzip, createZstdDecompress } from "node:zlib";
import type { GuestRoot, Sha256 } from "@fabric/contract";
import { archiveRoot, block, paxRecords, RootArchiveError, tarChecksumMatches, tarNumber, tarText } from "./root-image.ts";

/** One layer of a container image as its registry serves it. The caller has checked the file against the manifest. */
export interface ImageLayerFile {
  readonly path: string;
  readonly compression: "gzip" | "zstd" | "none";
  /** The digest of the uncompressed tar, from the image's configuration. */
  readonly diffId: Sha256;
}

interface TarEntry {
  path: string;
  type: string;
  mode: number;
  uid: number;
  gid: number;
  mtime: number;
  size: number;
  link: string;
  major: number;
  minor: number;
}

/** A file, directory, link or device. Hard links are several names of one inode. */
interface Inode extends Omit<TarEntry, "path"> {
  children?: Map<string, Name>;
  /** The path that carries its bytes in the flat archive. Other names become hard links to it. */
  at?: string;
}
/** `layer` is the last layer that named it. A whiteout hides only what lower layers left. */
interface Name { inode: Inode; layer: number }

/**
 * What an image may hold. The provider keeps every entry in its own memory while it merges the layers, so a small layer
 * must not be able to name more than fits. Linux allows no longer names or paths, and ext4 none that a guest could use.
 * `linkBytes` is the text of the symbolic links followed on the way to all entries, because a few links can make each
 * short entry a long walk.
 */
export const imageLimits = { entries: 1_500_000, nameBytes: 256 * 2 ** 20, linkBytes: 64 * 2 ** 20 };
const longestName = 255, longestPath = 4095, deepestPath = 1024;

const fileType = "0", hardLink = "1", symbolicLink = "2", directoryType = "5";
const flushBytes = 1 << 20;
const zeros = Buffer.alloc(block);
const padding = (size: number) => (block - size % block) % block;

function decompress({ path, compression }: ImageLayerFile, signal: AbortSignal): AsyncIterable<Buffer> {
  const source = createReadStream(path, { highWaterMark: 1 << 18, signal });
  if (compression === "none") return source;
  const unpacked = compression === "gzip" ? createGunzip({ chunkSize: 1 << 18 }) : createZstdDecompress({ chunkSize: 1 << 18 });
  // A read or format error destroys the last stream, whose reader then throws it.
  pipeline(source, unpacked, () => {});
  return unpacked;
}

/** Every entry of a tar, each followed by its bytes in pieces. Reads the source to its end. */
async function* readTar(source: AsyncIterable<Buffer>, label: string): AsyncGenerator<TarEntry | Buffer> {
  const refuse = (why: string) => new RootArchiveError(`${label} ${why}`);
  let pending: Buffer = Buffer.alloc(0), zeroBlocks = 0;
  let left = 0, skip = 0;
  let meta: { type: string; data: Buffer[] } | undefined;
  let longName: string | undefined, longLink: string | undefined, pax = new Map<string, string>();

  function entryAt(header: Buffer, type: string): TarEntry {
    for (const key of pax.keys()) if (key.startsWith("GNU.sparse.")) throw refuse("holds a sparse file, which Fabric cannot unpack.");
    const prefix = tarText(header, 257, 6) === "ustar" ? tarText(header, 345, 155) : "";
    const path = pax.get("path") ?? longName ?? (prefix ? `${prefix}/` : "") + tarText(header, 0, 100);
    const field = (key: string, start: number, length: number) => {
      const value = pax.has(key) ? Math.floor(Number(pax.get(key))) : tarNumber(header, start, length);
      if (!Number.isSafeInteger(value) || value < 0 && key !== "mtime") throw refuse(`gives ${JSON.stringify(path)} an invalid ${key}.`);
      return Math.max(0, value);
    };
    const link = pax.get("linkpath") ?? longLink ?? tarText(header, 157, 100);
    if (path.length > longestPath || link.length > longestPath) throw refuse(`holds a path of more than ${longestPath} bytes.`);
    const kind = type === "7" ? fileType : type;
    if (!"0123456".includes(kind)) throw refuse(`holds ${JSON.stringify(path)} of tar type ${JSON.stringify(type)}, which Fabric cannot unpack.`);
    return { path, type: kind === fileType && path.endsWith("/") ? directoryType : kind, mode: field("mode", 100, 8) & 0o7777,
      uid: field("uid", 108, 8), gid: field("gid", 116, 8), mtime: field("mtime", 136, 12),
      size: kind === fileType ? field("size", 124, 12) : 0, link,
      major: kind === "3" || kind === "4" ? tarNumber(header, 329, 8) : 0, minor: kind === "3" || kind === "4" ? tarNumber(header, 337, 8) : 0 };
  }

  for await (const chunk of source) {
    for (let at = 0; at < chunk.length;) {
      if (zeroBlocks === 2) break;
      if (left > 0) {
        const data = chunk.subarray(at, at + Math.min(left, chunk.length - at));
        at += data.length;
        left -= data.length;
        if (meta) meta.data.push(Buffer.from(data));
        else yield data;
        if (left === 0 && meta) {
          const bytes = Buffer.concat(meta.data);
          if (meta.type === "x") pax = paxRecords(bytes);
          else if (meta.type === "L") longName = tarText(bytes, 0, bytes.length);
          else if (meta.type === "K") longLink = tarText(bytes, 0, bytes.length);
          meta = undefined;
        }
        continue;
      }
      if (skip > 0) {
        const take = Math.min(skip, chunk.length - at);
        at += take;
        skip -= take;
        continue;
      }
      const take = Math.min(block - pending.length, chunk.length - at);
      pending = pending.length ? Buffer.concat([pending, chunk.subarray(at, at + take)]) : chunk.subarray(at, at + take);
      at += take;
      if (pending.length < block) { pending = Buffer.from(pending); break; }
      const header = pending;
      pending = Buffer.alloc(0);
      if (header.equals(zeros)) { zeroBlocks++; continue; }
      zeroBlocks = 0;
      if (!tarChecksumMatches(header)) throw refuse("is not a valid tar archive.");
      const type = String.fromCharCode(header[156] || 0x30);
      if ("xgLK".includes(type)) {
        const size = tarNumber(header, 124, 12);
        if (!Number.isSafeInteger(size) || size < 0 || size > 1 << 20) throw refuse("has an oversized extended header.");
        meta = size ? { type, data: [] } : undefined;
        left = size;
        skip = padding(size);
        continue;
      }
      const entry = entryAt(header, type);
      longName = longLink = undefined;
      pax = new Map();
      left = entry.size;
      skip = padding(entry.size);
      yield entry;
    }
  }
  if (zeroBlocks < 2 && (left > 0 || skip > 0 || pending.length > 0)) throw refuse("is truncated: it ends inside an entry.");
}

const emptyDirectory = (): Inode => ({ type: directoryType, mode: 0o755, uid: 0, gid: 0, mtime: 0, size: 0, link: "", major: 0, minor: 0, children: new Map() });

/** The merged file tree of an image's layers, built from the lowest up. */
class LayeredTree {
  readonly root = emptyDirectory();
  #layer = 0;
  #entries = 0;
  #nameBytes = 0;
  #linkBytes = 0;
  /** The layer in which a directory last lost what lower layers left. A second whiteout there finds nothing. */
  readonly #hidden = new WeakMap<Map<string, Name>, number>();
  readonly #limits: typeof imageLimits;

  constructor(limits: typeof imageLimits) { this.#limits = limits; }

  /** Counts everything the layers name, replaced files included, because they pass through memory too. */
  #count(name: string, link = "") {
    this.#nameBytes += name.length + link.length;
    if (name.length > longestName) throw new RootArchiveError(`The image has a file name of more than ${longestName} bytes.`);
    if (++this.#entries > this.#limits.entries) throw new RootArchiveError(`The image has more than ${this.#limits.entries} files and directories.`);
    if (this.#nameBytes > this.#limits.nameBytes) throw new RootArchiveError(`The names in the image take more than ${this.#limits.nameBytes} bytes.`);
  }

  nextLayer() { this.#layer++; }

  /** The directory at a path, through symbolic links and never above the image's root. With `create`, missing parts are made. */
  directory(path: string, create: boolean): Inode | undefined {
    const pending = path.split("/").reverse();
    const stack = [this.root];
    let links = 0, followed = 0;
    while (pending.length) {
      const part = pending.pop()!;
      if (part === "" || part === ".") continue;
      if (part === "..") {
        if (stack.length > 1) stack.pop();
        continue;
      }
      const children = stack.at(-1)!.children!;
      let name = children.get(part);
      if (name?.inode.type === symbolicLink) {
        if (++links > 40) throw new RootArchiveError(`The image has a loop of symbolic links at ${JSON.stringify(path)}.`);
        followed += name.inode.link.length;
        this.#linkBytes += name.inode.link.length;
        if (followed > longestPath) throw new RootArchiveError(`The image reaches ${JSON.stringify(path)} through symbolic links of more than ${longestPath} bytes.`);
        if (this.#linkBytes > this.#limits.linkBytes) throw new RootArchiveError(`The image reaches its files through symbolic links of more than ${this.#limits.linkBytes} bytes.`);
        if (name.inode.link.startsWith("/")) stack.length = 1;
        pending.push(...name.inode.link.split("/").reverse());
        continue;
      }
      if (!name?.inode.children) {
        if (!create) return undefined;
        this.#count(part);
        children.set(part, name = { inode: emptyDirectory(), layer: this.#layer });
      } else if (create) name.layer = this.#layer;
      stack.push(name.inode);
      if (stack.length > deepestPath) throw new RootArchiveError(`The image nests more than ${deepestPath} directories.`);
    }
    return stack.at(-1)!;
  }

  /** Remove what lower layers left in a directory, and keep what this layer has put there. */
  #hide(children: Map<string, Name>) {
    if (this.#hidden.get(children) === this.#layer) return;
    this.#hidden.set(children, this.#layer);
    for (const [name, child] of children) {
      if (child.layer < this.#layer) children.delete(name);
      else if (child.inode.children) this.#hide(child.inode.children);
    }
  }

  /** Apply one entry of the current layer. Returns the inode whose bytes follow, if any. */
  apply({ path, ...inode }: TarEntry): Inode | undefined {
    const parts = path.split("/").filter(part => part !== "" && part !== ".");
    if (parts.includes("..") || path.includes("\0")) throw new RootArchiveError(`The image has an unsafe entry name ${JSON.stringify(path)}.`);
    const base = parts.pop();
    this.#count(base?.replace(/^\.wh\./, "") ?? "", inode.link);
    if (base === undefined) return undefined;
    const { children } = this.directory(parts.join("/"), true)!;
    if (base === ".wh..wh..opq") {
      this.#hide(children!);
      return undefined;
    }
    // AUFS kept its own files under this prefix. They are not part of the image.
    if (base.startsWith(".wh..wh.")) return undefined;
    if (base.startsWith(".wh.")) {
      const hidden = children!.get(base.slice(4));
      if (hidden && hidden.layer < this.#layer) children!.delete(base.slice(4));
      else if (hidden?.inode.children) this.#hide(hidden.inode.children);
      return undefined;
    }
    const existing = children!.get(base)?.inode;
    if (inode.type === hardLink) {
      const target = inode.link.split("/").filter(part => part !== "" && part !== ".");
      const name = target.pop() ?? "";
      const linked = target.includes("..") ? undefined : this.directory(target.join("/"), false)?.children!.get(name)?.inode;
      if (!linked || linked.children) throw new RootArchiveError(`The image links ${JSON.stringify(path)} to ${JSON.stringify(inode.link)}, which is not a file in it.`);
      children!.set(base, { inode: linked, layer: this.#layer });
      return undefined;
    }
    const applied: Inode = inode;
    if (inode.type === directoryType) applied.children = existing?.children ?? new Map();
    children!.set(base, { inode: applied, layer: this.#layer });
    return inode.type === fileType ? applied : undefined;
  }
}

function header(name: string, inode: Omit<Inode, "children" | "at">, link: string) {
  const bytes = Buffer.alloc(block);
  const put = (value: number, start: number, length: number) => {
    const octal = value.toString(8);
    if (octal.length < length) bytes.write(octal.padStart(length - 1, "0"), start, "latin1");
    else {
      for (let index = start + length - 1; index > start; index--) {
        bytes[index] = value % 256;
        value = Math.floor(value / 256);
      }
      bytes[start] = 0x80;
    }
  };
  bytes.write(name, 0, 100, "latin1");
  put(inode.mode, 100, 8);
  put(inode.uid, 108, 8);
  put(inode.gid, 116, 8);
  put(inode.size, 124, 12);
  put(inode.mtime, 136, 12);
  bytes.write(inode.type, 156, "latin1");
  bytes.write(link, 157, 100, "latin1");
  bytes.write("ustar\x0000", 257, "latin1");
  put(inode.major, 329, 8);
  put(inode.minor, 337, 8);
  bytes.fill(" ", 148, 156);
  bytes.write(bytes.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0") + "\0 ", 148, "latin1");
  return bytes;
}

/** An entry's header, after GNU records for a name or link target that does not fit in it. */
function headers(path: string, inode: Omit<Inode, "children" | "at">, link = inode.type === symbolicLink ? inode.link : "") {
  const parts: Buffer[] = [];
  for (const [type, value] of [["K", link], ["L", path]] as const) {
    if (value.length <= 100) continue;
    const data = Buffer.from(value + "\0", "latin1");
    parts.push(header("././@LongLink", { ...emptyDirectory(), type, mode: 0o644, size: data.length }, ""), data, Buffer.alloc(padding(data.length)));
  }
  return Buffer.concat([...parts, header(path, inode, link)]);
}

/** The length of what `headers` returns. */
function headerBytes(path: string, link: string) {
  let bytes = block;
  for (const value of [link, path]) if (value.length > 100) bytes += block + value.length + 1 + padding(value.length + 1);
  return bytes;
}

/** Every path of a tree in byte order, a directory before what it holds. */
function* names(children: Map<string, Name>, parent = ""): Generator<[string, Inode]> {
  for (const name of [...children.keys()].sort()) {
    const { inode } = children.get(name)!;
    yield [parent + name, inode];
    if (inode.children) yield* names(inode.children, `${parent}${name}/`);
  }
}

/** An image's layers read and checked. `write` produces the one archive they add up to, whose size is known beforehand. */
export interface FlatImage {
  readonly archiveBytes: number;
  readonly imageBytes: number;
  write(output: FileHandle, signal: AbortSignal): Promise<GuestRoot>;
}

/**
 * Merge an image's layers, lowest first, as a container runtime does: whiteouts hide what lower layers left, and an
 * upper layer replaces files but merges directories. Every layer is checked against its digest in the image's
 * configuration. The same layers always give the same archive. Extended attributes, file capabilities among them, are not kept.
 */
export async function flattenLayers(layers: readonly ImageLayerFile[],
  { signal, workingDir, maxBytes, limits = imageLimits }: { signal: AbortSignal; workingDir?: string | undefined; maxBytes: number; limits?: typeof imageLimits }): Promise<FlatImage> {
  const tree = new LayeredTree(limits);
  const files: (Inode | undefined)[][] = [];
  let unpacked = 0;
  for (const [index, layer] of layers.entries()) {
    const hash = createHash("sha256");
    const label = `Image layer ${index + 1}`;
    async function* hashed() {
      for await (const chunk of decompress(layer, signal)) {
        unpacked += chunk.length;
        if (unpacked > maxBytes) throw new RootArchiveError(`The image unpacks to more than the ${maxBytes} bytes of disk space available for staging.`);
        hash.update(chunk);
        yield chunk;
      }
    }
    tree.nextLayer();
    const inodes: (Inode | undefined)[] = [];
    try {
      for await (const item of readTar(hashed(), label)) if (!Buffer.isBuffer(item)) inodes.push(tree.apply(item));
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof RootArchiveError) throw error;
      throw new RootArchiveError(`${label} cannot be unpacked: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (hash.digest("hex") !== layer.diffId) throw new RootArchiveError(`${label} does not match its digest in the image's configuration.`);
    files.push(inodes);
  }
  // A container runtime creates the working directory when the image lacks it.
  if (workingDir) tree.directory(Buffer.from(workingDir).toString("latin1"), true);

  // Directories come first, so every file finds its parent, and hard links last, after the file they name. Only sizes
  // are worked out here. The headers of a large image would not fit in memory together.
  let entries = 0, archiveBytes = 2 * block, pathBytes = 0;
  for (const [path, inode] of names(tree.root.children!)) {
    const target = inode.at;
    entries++;
    pathBytes += path.length;
    if (path.length > longestPath) throw new RootArchiveError(`The image holds a path of more than ${longestPath} bytes.`);
    if (pathBytes > limits.nameBytes) throw new RootArchiveError(`The paths in the image take more than ${limits.nameBytes} bytes.`);
    if (target === undefined) inode.at = path;
    archiveBytes += headerBytes(path, target ?? (inode.type === symbolicLink ? inode.link : ""));
    if (target === undefined && inode.type === fileType) archiveBytes += inode.size + padding(inode.size);
  }
  if (!entries) throw new RootArchiveError("The image holds no files.");

  async function* archive(signal: AbortSignal): AsyncGenerator<Buffer> {
    for (const [path, inode] of names(tree.root.children!)) if (inode.children) yield headers(path, inode);
    for (const [path, inode] of names(tree.root.children!)) if (!inode.children && inode.type !== fileType && inode.at === path) yield headers(path, inode);
    for (const [index, layer] of layers.entries()) {
      let at = -1, kept: Inode | undefined, left = 0;
      for await (const item of readTar(decompress(layer, signal), `Image layer ${index + 1}`)) {
        if (Buffer.isBuffer(item)) {
          if (!kept) continue;
          yield item;
          left -= item.length;
        } else {
          kept = files[index]![++at];
          // An inode that no name reaches was replaced or hidden by a later layer.
          if (kept?.at === undefined) { kept = undefined; continue; }
          yield headers(kept.at, kept);
          left = kept.size;
        }
        if (left === 0 && kept.size % block) yield zeros.subarray(0, padding(kept.size));
      }
    }
    for (const [path, inode] of names(tree.root.children!)) if (inode.at !== path) yield headers(path, { ...inode, type: hardLink, size: 0 }, inode.at);
    yield zeros;
    yield zeros;
  }

  return {
    archiveBytes, imageBytes: archiveRoot("0".repeat(64), archiveBytes, entries).imageBytes,
    async write(output, signal) {
      const hash = createHash("sha256");
      let written = 0;
      async function* batches() {
        let parts: Buffer[] = [], size = 0;
        const flush = () => {
          const batch = Buffer.concat(parts);
          parts = [];
          size = 0;
          written += batch.length;
          hash.update(batch);
          return batch;
        };
        for await (const part of archive(signal)) {
          parts.push(part);
          size += part.length;
          if (size >= flushBytes) yield flush();
        }
        yield flush();
      }
      await output.writeFile(batches(), { signal });
      if (written !== archiveBytes) throw new RootArchiveError("The image's layers changed while Fabric unpacked them.");
      return archiveRoot(hash.digest("hex"), archiveBytes, entries);
    },
  };
}
