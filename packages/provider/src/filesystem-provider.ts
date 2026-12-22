import { Buffer } from "node:buffer";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { constants, fchmod, fstat, fsync, ftruncate, futimes } from "node:fs";
import type { BigIntStats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ServerOptions as TlsOptions } from "node:https";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { isAbsolute, parse, resolve } from "node:path";
import { promisify } from "node:util";
import type { Fs, FsAttr, FsFile, FsSetAttr } from "@fabric/guest/filesystem";
import { decodeJsonText, filesystemBytesType, filesystemChunkBytes, filesystemWriteHeader } from "@fabric/contract";
import { isPeerMappingCache, isPeerWalkName, isUnboundMountName, peerLockStatus, peerWalkNames } from "@fabric/contract/peer";
import type { FileCreator } from "@fabric/contract/peer";
import { field, isRecord } from "@fabric/contract/wire";
import { fileAttributesVersion } from "@fabric/peer";
import { fileDescriptorLimitMessage } from "@fabric/peer/native";
import { createExportFileTables } from "./file-locks.ts";
import type { ExportFileTables, OpenFileLocks } from "./file-locks.ts";
import type { FileId, FileOwner, FileOwners, Patience } from "./file-owners.ts";

export interface FilesystemAccess {
  readonly scope: string;
  readonly mode: "ro" | "rw";
  /** Throws when access has ended. Returns a promise while access waits for a fresh membership view. */
  readonly check?: () => Promise<void> | undefined;
  readonly nextHandle?: () => number;
  readonly native?: NativeHandles;
}

export interface NativeHandles {
  register(fd: number, writable: boolean): number;
  use<T>(handle: number, operation: (fd: number, writable: boolean) => Promise<T>): Promise<T>;
}

export type FilesystemServerOptions = {
  root: string;
  allowOrigins?: readonly string[];
  tls?: TlsOptions;
  token: string;
};

type NodeFilesystem = Fs & { create(path: string, mode: number, options?: { append?: boolean }): FsFile | Promise<FsFile> } & Required<Pick<Fs, "mkdir" | "symlink" | "readlink" | "remove" | "rename" | "link" | "setattr" | "statfs">>;
type NodeFile = FsFile & Required<Pick<FsFile, "getattr" | "setattr" | "fsync" | "close">>;
type PathOp = (...args: unknown[]) => unknown;
type FileOp = (entry: OpenHandle, ...args: any[]) => unknown;

interface OpenHandle {
  file: NodeFile;
  lastUsed: number;
  queue: HandleQueue;
  access: FilesystemAccess | undefined;
  locks?: OpenFileLocks;
  holdsMapClaim?: true;
  closing?: Promise<void>;
}

interface HandleQueue {
  barrier: Promise<unknown>;
  readers: Set<Promise<unknown>>;
  readSlots: number;
  activeReaders: number;
}

const readOnlyOperations = new Set(["getattr", "walk", "readdir", "open", "readlink", "statfs", "read", "fileGetattr", "closeFile", "getLock"]);
const maxBodyBytes = 192 * 1024;
const handleTtlMs = 30 * 60 * 1000;
const maxConcurrentHandleReads = 8;
const descriptorStat = (fd: number) => new Promise<BigIntStats>((resolve, reject) => {
  fstat(fd, { bigint: true }, (error, stat) => error ? reject(error) : resolve(stat));
});
const descriptorSync = promisify(fsync);
const descriptorChmod = promisify(fchmod);
const descriptorTruncate = promisify(ftruncate);
const descriptorTimes = promisify(futimes);

class RequestError extends Error {
  declare code: string;
  declare status: number;

  constructor(code: string, message = code, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function json(status: number, value: unknown) {
  const body = Buffer.from(JSON.stringify(value, (_, field: unknown) => typeof field === "bigint" ? field.toString() : field));
  return { status, binary: false, body };
}

export function filesystemFailure(error: unknown) {
  const errno = field(error, "code");
  const code = typeof errno === "string" && /^E[A-Z0-9]+$/.test(errno) ? errno : "EIO";
  const declared = field(error, "status");
  const status = error instanceof RequestError ? error.status : typeof declared === "number" ? declared : 500;
  const message = error instanceof RequestError || typeof declared === "number"
    ? error instanceof Error ? error.message : code
    : code;
  return json(status, { error: { code, message } });
}

async function readBody(request: IncomingMessage, limit: number) {
  const tooLarge = () => new RequestError("E2BIG", "Filesystem request exceeds the size limit", 413);
  if (Number(request.headers["content-length"]) > limit) throw tooLarge();
  const chunks: Buffer[] = [];
  let bytes = 0;
  // The incoming request uses Node's default binary encoding.
  for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes > limit) throw tooLarge();
    chunks.push(chunk);
  }
  return chunks[0] && chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, bytes);
}

function parseJson(text: string): unknown {
  const decoded = decodeJsonText(text);
  if (!decoded.ok) throw new RequestError("EINVAL", "Expected a JSON request");
  return decoded.value;
}

function parseRequest(body: Buffer, writeArgs: string | undefined): unknown {
  if (writeArgs !== undefined) {
    if (body.length > filesystemChunkBytes) throw new RequestError("E2BIG", "Filesystem request exceeds the size limit", 413);
    const args = parseJson(writeArgs);
    if (!Array.isArray(args) || args.length !== 2) throw new RequestError("EINVAL", "Expected a binary write handle and offset");
    return { op: "write", args: [...args, body] };
  }
  if (body.length > maxBodyBytes) throw new RequestError("E2BIG", "Filesystem request exceeds the size limit", 413);
  return parseJson(body.toString());
}

function integer(value: unknown, limit = Number.MAX_SAFE_INTEGER) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > limit) throw new RequestError("EINVAL", "Invalid integer");
  return value;
}

function flag(value: unknown) {
  if (typeof value !== "boolean") throw new RequestError("EINVAL", "Expected a boolean flag");
  return value;
}

function object(value: unknown) {
  if (!isRecord(value)) throw new RequestError("EINVAL", "Expected an object");
  return value;
}

function mode(value: unknown) {
  // Guest permission changes must not introduce setuid or setgid bits on the host.
  return integer(value, 0o7777) & 0o1777;
}

function ownership(value: unknown): FileCreator {
  const { uid, gid } = object(value);
  return { ...(uid !== undefined && { uid: integer(uid, 0xffffffff) }), ...(gid !== undefined && { gid: integer(gid, 0xffffffff) }) };
}

/** Without a table of owners the guest's uid and gid change nothing: the files are the host user's. */
function attributes(value: unknown): FsSetAttr {
  const { mode: permissions, size, atimeMs, mtimeMs } = object(value);
  const result: FsSetAttr = {};
  if (permissions !== undefined) result.mode = mode(permissions);
  if (size !== undefined) result.size = integer(size);
  const timestamps = { atimeMs, mtimeMs };
  const names: (keyof typeof timestamps)[] = ["atimeMs", "mtimeMs"];
  for (const name of names) {
    const time = timestamps[name];
    if (time === undefined) continue;
    if (typeof time !== "number" || !Number.isFinite(time)) throw new RequestError("EINVAL", "Invalid file timestamp");
    result[name] = time;
  }
  return result;
}

function openFlags(value: unknown) {
  const { read, write, truncate, append } = object(value);
  const flags = { read: flag(read), write: flag(write), truncate: flag(truncate), append: flag(append) };
  if ((!flags.read && !flags.write) || (flags.truncate && !flags.write)) throw new RequestError("EINVAL", "Invalid open flags");
  return flags;
}

function nativeFile(native: NativeHandles, id: number) {
  return {
    fsync: () => native.use(id, fd => descriptorSync(fd)),
    setattr: (attr: FsSetAttr) => native.use(id, async (fd, writable) => {
      if (attr.size !== undefined) {
        if (!writable) throw new RequestError("EBADF", "Handle is read-only");
        await descriptorTruncate(fd, attr.size);
      }
      if (attr.mode !== undefined) await descriptorChmod(fd, attr.mode);
      if (attr.atimeMs !== undefined || attr.mtimeMs !== undefined) {
        const stat = await descriptorStat(fd);
        await descriptorTimes(fd, attr.atimeMs === undefined ? Number(stat.atimeNs) / 1e9 : attr.atimeMs / 1e3,
          attr.mtimeMs === undefined ? Number(stat.mtimeNs) / 1e9 : attr.mtimeMs / 1e3);
      }
    }),
  };
}

function mappingMount(access: FilesystemAccess | undefined, mount: unknown): string {
  if (access) {
    if (mount !== undefined) throw new RequestError("EINVAL", "A bound mount does not name itself");
    return access.scope;
  }
  if (!isUnboundMountName(mount)) throw new RequestError("EINVAL", "Invalid mapping mount");
  return `client:${mount}`;
}

function digest(value: string) {
  return createHash("sha256").update(value).digest();
}

export function filesystemAccessError(status: number, message: string) {
  return Object.assign(new Error(message), { status, code: "EACCES" });
}

export async function createFilesystemOperations(root: string, tables: ExportFileTables, owners?: FileOwners) {
  if (typeof root !== "string" || !isAbsolute(root)) throw new TypeError("A filesystem provider needs an absolute directory");
  const directory = await realpath(root);
  const identity = await lstat(directory, { bigint: true });
  if (!identity.isDirectory() || directory === parse(directory).root) throw new TypeError("Export a workspace directory");
  // The concrete Node filesystem implements these methods, which the generic Fs interface makes optional.
  const { nodeFs } = await import(/* webpackIgnore: true */ "@fabric/guest/filesystem");
  const fs = nodeFs(directory) as NodeFilesystem;
  // A mount numbers its own handles, so a handle number names a file only together with the mount that opened it.
  // Two mounts of one export both open handle 1. Keyed by the number alone, the second replaced the first.
  const handles = new Map<string, OpenHandle>();
  const { descriptors, openLocks } = tables;
  const descriptorLimit = () => new RequestError("EMFILE", fileDescriptorLimitMessage(descriptors.fileDescriptorLimit()), 503);
  const handleKey = (permission: FilesystemAccess | undefined, handle: string) =>
    permission === undefined ? handle : `${permission.scope}/${handle}`;
  const cacheAttributes = (attr: FsAttr & { birthtimeNs?: bigint }) => {
    const owner: FileOwner | undefined = owners?.of(attr);
    const { birthtimeNs: _, ...shown } = attr;
    // Atime changes on reads, so including it would invalidate useful pages.
    return { ...shown, ...(owner && { uid: owner.uid, gid: owner.gid }), version: fileAttributesVersion(attr) };
  };
  /** The attributes a guest sees, with the owner of a file whose creation has ended. */
  const shownAttributes = async (attr: FsAttr & { birthtimeNs?: bigint }, patience: Patience = {}) => {
    await owners?.settled(attr, patience);
    return cacheAttributes(attr);
  };
  async function chownFile(file: FileId, owner: FileCreator) {
    await owners?.settled(file, {});
    owners?.set(file, owner);
  }
  /** Create a file with `make`, which records the owner. Lookups that find the file wait until then. */
  async function creating<T>(creator: FileCreator, make: () => Promise<T>) {
    const end = owners?.begin(creator);
    try { return await make(); }
    finally { end?.(); }
  }
  /** Mark the record of a file that loses its last name. */
  const unnamed = async (path: string) => {
    const attr = owners && await fs.getattr(path);
    return () => { if (attr && (attr.type === "dir" || (attr.nlink ?? 1) <= 1)) owners?.unlink(attr); };
  };
  const missing = (error: unknown) => {
    if (field(error, "code") !== "ENOENT") throw error;
    return () => {};
  };
  let stopping = false;
  let namespaceTail: Promise<unknown> = Promise.resolve();
  const namespaceReaders = new Set<Promise<unknown>>();

  async function checkRoot() {
    const current = await lstat(directory, { bigint: true });
    if (current.ino !== identity.ino || current.dev !== identity.dev) throw new RequestError("ESTALE", "Workspace root changed");
  }

  async function checkPath(path: unknown, { child = false, directory: expectDirectory = false } = {}) {
    if (typeof path !== "string" || !path.startsWith("/") || path.includes("\0") || Buffer.byteLength(path) > 4096) {
      throw new RequestError("EINVAL", "Invalid workspace path");
    }
    if (path === "/") {
      if (child) throw new RequestError("EBUSY", "Operation requires a child of the workspace root");
      return path;
    }
    const parts = path.slice(1).split("/");
    if (parts.some(part => !part || part === "." || part === ".." || Buffer.byteLength(part) > 255 ||
      (process.platform === "win32" && /[\\:]/.test(part)))) throw new RequestError("EINVAL", "Invalid workspace path");
    let prefix = directory;
    for (const part of expectDirectory ? parts : parts.slice(0, -1)) {
      prefix = resolve(prefix, part);
      const entry = await lstat(prefix);
      if (!entry.isDirectory()) throw new RequestError(entry.isSymbolicLink() ? "ELOOP" : "ENOTDIR");
    }
    return path;
  }

  function withNamespace<T>(operation: () => T | Promise<T>, exclusive: boolean) {
    // Readers can overlap, but a remote rename or symlink cannot change a path after its check.
    if (exclusive) {
      const run = Promise.all([namespaceTail, ...namespaceReaders]).then(operation);
      namespaceTail = run.catch(() => {});
      return run;
    }
    const run = namespaceTail.then(operation);
    const settled = run.catch(() => {});
    namespaceReaders.add(settled);
    void settled.then(() => namespaceReaders.delete(settled));
    return run;
  }

  /** An open answers the attributes of the descriptor it opened, after any truncation; a create answers none. */
  async function openHandle(open: () => FsFile | Promise<FsFile>, permission: FilesystemAccess | undefined, created?: FileCreator) {
    if (!descriptors.reserveFileDescriptor()) throw descriptorLimit();
    try {
      // Handles from nodeFs always implement metadata, sync and close.
      const id = permission?.nextHandle?.();
      const file = await open() as NodeFile;
      try {
        const opened = await file.getattr();
        if (created) owners?.set(opened, created);
        const attr = created ? cacheAttributes(opened) : await shownAttributes(opened);
        const handle = id === undefined ? randomUUID() : String(id);
        const locks = attr.dev !== undefined && attr.ino !== undefined
          ? openLocks(attr.dev, attr.ino, permission?.scope ?? handle, handle, !!file.write) : undefined;
        handles.set(handleKey(permission, handle), {
          file, lastUsed: Date.now(), queue: createHandleQueue(), access: permission, ...(locks && { locks }),
        });
        return { handle, writable: !!file.write, ...(!created && { attr }) };
      } catch (error) {
        await Promise.resolve().then(() => file.close()).catch(() => {});
        throw error;
      }
    } catch (error) {
      descriptors.releaseFileDescriptor();
      if (field(error, "code") === "EMFILE") throw descriptorLimit();
      throw error;
    }
  }

  async function closeFile(key: string) {
    const entry = handles.get(key);
    if (!entry) return;
    return entry.closing ??= enqueueExclusive(entry.queue, async () => {
      try { entry.locks?.close(); }
      finally { await entry.file.close(); }
    }).finally(() => {
      handles.delete(key);
      descriptors.releaseFileDescriptor();
    });
  }

  function createHandleQueue(): HandleQueue {
    return { barrier: Promise.resolve(), readers: new Set(), readSlots: maxConcurrentHandleReads, activeReaders: 0 };
  }

  async function lookup(path: unknown, patience?: Patience) {
    const checkedPath = await checkPath(path);
    return shownAttributes(await fs.getattr(checkedPath), patience);
  }

  const pathOps: Record<string, PathOp> = {
    getattr(path) { return lookup(path); },
    /**
     * Resolve `names` one after another below `path`, as that many getattrs would, and answer the attributes of each name
     * resolved. It stops after a name that is not a directory, and at the first that does not resolve, which is an error
     * only when it is the first.
     */
    async walk(path, names) {
      if (!Array.isArray(names) || names.length < 1 || names.length > peerWalkNames || !names.every(isPeerWalkName)) {
        throw new RequestError("EINVAL", "Invalid walk names");
      }
      if (typeof path !== "string") throw new RequestError("EINVAL", "Invalid workspace path");
      const walked: FsAttr[] = [], patience: Patience = {};
      let at = path;
      for (const name of names) {
        at = at === "/" ? `/${name}` : `${at}/${name}`;
        let attr;
        try { attr = await lookup(at, patience); }
        catch (error) {
          if (!walked.length) throw error;
          break;
        }
        walked.push(attr);
        if (attr.type !== "dir") break;
      }
      return walked;
    },
    async readdir(path) {
      const checkedPath = await checkPath(path, { directory: true });
      return fs.readdir(checkedPath);
    },
    async mkdir(path, permissions, creator = {}) {
      const checkedPath = await checkPath(path, { child: true });
      const owner = ownership(creator);
      await creating(owner, async () => {
        await fs.mkdir(checkedPath, mode(permissions));
        if (owners) owners.set(await fs.getattr(checkedPath), owner);
      });
    },
    async symlink(path, target, creator = {}) {
      const checkedPath = await checkPath(path, { child: true });
      if (typeof target !== "string" || !target || target.includes("\0") || Buffer.byteLength(target) > 4096) {
        throw new RequestError("EINVAL", "Invalid symbolic link target");
      }
      const owner = ownership(creator);
      await creating(owner, async () => {
        await fs.symlink(checkedPath, target);
        if (owners) owners.set(await fs.getattr(checkedPath), owner);
      });
    },
    async readlink(path) {
      const checkedPath = await checkPath(path, { child: true });
      return fs.readlink(checkedPath);
    },
    async remove(path, dir) {
      const checkedPath = await checkPath(path, { child: true });
      const forget = await unnamed(checkedPath);
      await fs.remove(checkedPath, flag(dir));
      forget();
    },
    async rename(from, to) {
      const checkedFrom = await checkPath(from, { child: true });
      const checkedTo = await checkPath(to, { child: true });
      const forget = checkedFrom === checkedTo ? () => {} : await unnamed(checkedTo).catch(missing);
      await fs.rename(checkedFrom, checkedTo);
      forget();
    },
    async link(target, path) {
      const checkedTarget = await checkPath(target, { child: true });
      const checkedPath = await checkPath(path, { child: true });
      return fs.link(checkedTarget, checkedPath);
    },
    async setattr(path, attr) {
      const changes = attributes(attr), owner = ownership(attr);
      const chown = owners && Object.keys(owner).length > 0;
      // Only the owner of the export's own directory can change.
      const checkedPath = await checkPath(path, { child: !chown || Object.keys(changes).length > 0 });
      if (chown) {
        const file = await fs.getattr(checkedPath);
        if (checkedPath === "/") return owners.setRoot(file, owner);
        await chownFile(file, owner);
      }
      await fs.setattr(checkedPath, changes);
    },
    statfs() { return fs.statfs(); },
  };
  const exclusive = new Set(["rename", "remove", "symlink"]);
  // A client built before guest owners, or one that has seen none, names no creator.
  const namesCreator = new Set(["mkdir", "symlink"]);
  const fileOps: Record<string, FileOp> = {
    async read({ file }, offset, length) {
      const count = integer(length, filesystemChunkBytes);
      const data = await file.read(integer(offset, Number.MAX_SAFE_INTEGER - count), count);
      return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    },
    write({ file }, offset, data) {
      if (!file.write) throw new RequestError("EBADF", "Handle is read-only");
      if (!Buffer.isBuffer(data)) throw new RequestError("EINVAL", "Expected a binary write body");
      return file.write(integer(offset, Number.MAX_SAFE_INTEGER - data.length), data);
    },
    lockFile(entry, request) {
      if (!entry.locks) throw new RequestError("EINVAL", "Locked file has no stable identity");
      const value = object(request);
      const type = value.type;
      if (type !== 0 && type !== 1 && type !== 2) throw new RequestError("EINVAL", "Invalid lock type");
      const block = flag(value.block);
      const start = integer(value.start, Number.MAX_SAFE_INTEGER);
      const length = integer(value.length, Math.min(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER - start + 1));
      const procId = integer(value.procId, 0xffffffff);
      return entry.locks.lock({ type, block, start, length, procId });
    },
    getLock(entry, request) {
      if (!entry.locks) throw new RequestError("EINVAL", "Locked file has no stable identity");
      const value = object(request);
      const type = value.type;
      if (type !== 0 && type !== 1) throw new RequestError("EINVAL", "Invalid lock query type");
      const start = integer(value.start, Number.MAX_SAFE_INTEGER);
      const length = integer(value.length, Math.min(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER - start + 1));
      const procId = integer(value.procId, 0xffffffff);
      return entry.locks.query({ type, start, length, procId });
    },
    claimMapping(entry, request) {
      if (!entry.file.write) throw new RequestError("EBADF", "Handle is read-only");
      if (!entry.locks) throw new RequestError("EINVAL", "Mapped file has no stable identity");
      const { cache, mount, ...unknown } = object(request);
      if (!isPeerMappingCache(cache) || Object.keys(unknown).length) throw new RequestError("EINVAL", "Invalid mapping claim");
      const result = entry.locks.claimMapping(cache, mappingMount(entry.access, mount));
      if (result.status === peerLockStatus.success) entry.holdsMapClaim = true;
      return result;
    },
    async fileGetattr({ file }) { return shownAttributes(await file.getattr()); },
    async fileSetattr({ file }, attr) {
      const owner = ownership(attr);
      if (Object.keys(owner).length) await chownFile(await file.getattr(), owner);
      await file.setattr(attributes(attr));
    },
    fsync({ file }) { return file.fsync(); },
  };

  async function checkAccess(permission: FilesystemAccess | undefined, op: string) {
    await permission?.check?.();
    if (stopping) throw new RequestError("ESHUTDOWN", "The filesystem provider is shutting down", 503);
    if (!permission) return;
    if (permission.mode === "ro" && !readOnlyOperations.has(op)) throw new RequestError("EROFS", "Mount grant is read-only", 403);
  }

  function enqueueRead<T>(queue: HandleQueue, operation: () => T | Promise<T>): Promise<T> {
    // Capture the current exclusive barrier. Reads do not replace it, so reads submitted before the same mutation
    // overlap while reads submitted after that mutation wait for the mutation.
    const barrier = queue.barrier;
    const read = barrier.then(async () => {
      while (queue.activeReaders >= queue.readSlots) await Promise.race(queue.readers);
      queue.activeReaders++;
      try {
        return await operation();
      } finally {
        queue.activeReaders--;
      }
    });
    // The tracking promise settles with the read and never rejects. A failed read rejects its own caller only: it
    // must not reject a read that waits for a slot, and it must not be left as an unhandled rejection.
    const tracked: Promise<void> = read.then(() => {}, () => {}).finally(() => { queue.readers.delete(tracked); });
    queue.readers.add(tracked);
    return read;
  }

  function enqueueExclusive<T>(queue: HandleQueue, operation: () => T | Promise<T>): Promise<T> {
    const previousBarrier = queue.barrier;
    // Snapshot reads submitted before this barrier. The barrier only advances after those reads and the preceding
    // exclusive operation settle, preserving dispatch order without serializing independent reads.
    const precedingReaders = [...queue.readers];
    const run = previousBarrier.then(() => Promise.allSettled(precedingReaders)).then(operation);
    queue.barrier = run.catch(() => {});
    return run;
  }

  async function dispatch(body: unknown, permission: FilesystemAccess | undefined) {
    const { op, args } = object(body);
    if (typeof op !== "string" || !Array.isArray(args)) throw new RequestError("EINVAL", "Expected a filesystem operation and arguments");
    await checkAccess(permission, op);
    if ((op === "open" || op === "create") && (args.length === 2 || (op === "create" && args.length === 3))) {
      return withNamespace(async () => {
        await checkRoot();
        const path = await checkPath(args[0], { child: true });
        await checkAccess(permission, op);
        const append = op === "create" && args[2] !== undefined && flag(object(args[2]).append);
        const creator = op === "create" && args[2] !== undefined ? ownership(args[2]) : {};
        if (permission?.native) {
          if (op !== "create") throw new RequestError("EINVAL", "Open requires the native path operation");
          const { O_RDWR, O_CREAT, O_EXCL, O_NOFOLLOW, O_NONBLOCK, O_APPEND } = constants;
          const { native } = permission;
          return creating(creator, async () => {
            if (!descriptors.reserveFileDescriptor()) throw descriptorLimit();
            let registered = false;
            try {
              const descriptor = await open(resolve(directory, `.${path}`), O_RDWR | O_CREAT | O_EXCL | O_NOFOLLOW | O_NONBLOCK | (append ? O_APPEND : 0), mode(args[1]));
              try {
                await checkAccess(permission, op);
                if (owners) owners.set(await descriptor.stat({ bigint: true }), creator);
                const handle = native.register(descriptor.fd, true);
                registered = true;
                return { handle: String(handle), writable: true };
              } finally { await descriptor.close(); }
            } catch (error) {
              if (field(error, "code") === "EMFILE" || field(error, "errno") === 24) throw descriptorLimit();
              throw error;
            } finally {
              if (!registered) descriptors.releaseFileDescriptor();
            }
          });
        }
        if (op === "create") return creating(creator, () => openHandle(() => fs.create(path, mode(args[1]), { append }), permission, creator));
        const flags = openFlags(args[1]);
        if (permission?.mode === "ro" && (flags.write || flags.truncate || flags.append)) {
          throw new RequestError("EROFS", "Mount grant is read-only", 403);
        }
        return openHandle(() => fs.open(path, flags), permission);
      }, false);
    }
    const pathOp = Object.hasOwn(pathOps, op) ? pathOps[op] : undefined;
    if (pathOp && (args.length === pathOp.length || namesCreator.has(op) && args.length === pathOp.length + 1)) {
      return withNamespace(async () => {
        await checkRoot();
        await checkAccess(permission, op);
        return pathOp(...args);
      }, exclusive.has(op));
    }
    const [handle, ...rest]: unknown[] = args;
    if (permission?.native) {
      if (typeof handle !== "string" || !/^[1-9][0-9]{0,9}$/.test(handle) || Number(handle) > 0xffffffff) {
        throw new RequestError("EBADF", "Unknown or expired file handle");
      }
      const file = nativeFile(permission.native, Number(handle));
      if (op === "fileSetattr" && rest.length === 1) {
        const owner = ownership(rest[0]);
        if (owners && Object.keys(owner).length) await chownFile(await permission.native.use(Number(handle), descriptorStat), owner);
        return file.setattr(attributes(rest[0]));
      }
      if (op === "fsync" && rest.length === 0) return file.fsync();
      throw new RequestError("EINVAL", "Invalid native filesystem operation or arguments");
    }
    const entry = typeof handle === "string" ? handles.get(handleKey(permission, handle)) : undefined;
    if (entry && entry.access?.scope !== permission?.scope) throw new RequestError("EBADF", "Unknown or expired file handle");
    if (op === "closeFile" && args.length === 1 && typeof handle === "string") return closeFile(handleKey(permission, handle));
    const fileOp = Object.hasOwn(fileOps, op) ? fileOps[op] : undefined;
    if (fileOp && args.length === fileOp.length) {
      if (!entry || entry.closing) throw new RequestError("EBADF", "Unknown or expired file handle");
      entry.lastUsed = Date.now();
      const run = op === "read"
        ? enqueueRead(entry.queue, async () => {
            await checkAccess(permission, op);
            return fileOp(entry, ...rest);
          })
        : enqueueExclusive(entry.queue, async () => {
        await checkAccess(permission, op);
        return fileOp(entry, ...rest);
      });
      return run;
    }
    throw new RequestError("EINVAL", "Invalid filesystem operation or arguments");
  }

  const timer = setInterval(() => {
    const cutoff = Date.now() - handleTtlMs;
    for (const [handle, entry] of handles) {
      if (!entry.holdsMapClaim && entry.lastUsed <= cutoff) {
        void closeFile(handle).catch(() => {});
      }
    }
  }, 60 * 1000);
  timer.unref();
  let disposed: Promise<void> | undefined;
  function disposeFiles() {
    stopping = true;
    owners?.release();
    clearInterval(timer);
    // Namespace operations can still be opening handles. Wait before taking the final handle list.
    return disposed ??= Promise.all([namespaceTail, ...namespaceReaders]).then(async () => {
      await Promise.allSettled([...handles.keys()].map(closeFile));
    });
  }
  return {
    execute: dispatch,
    async openRoot() {
      const descriptor = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        const stat = await descriptor.stat({ bigint: true });
        if (stat.dev !== identity.dev || stat.ino !== identity.ino) throw new RequestError("ESTALE", "Workspace root changed");
        return { descriptor, path: directory };
      } catch (error) {
        await descriptor.close();
        throw error;
      }
    },
    async closeScope(scope: string) {
      await Promise.allSettled([...handles].flatMap(([handle, entry]) => entry.access?.scope === scope ? [closeFile(handle)] : []));
    },
    close: disposeFiles,
  };
}

export async function createFilesystemServer({ root, token, allowOrigins = [], tls }: FilesystemServerOptions) {
  if (typeof token !== "string" || token.length < 16) throw new TypeError("A filesystem provider needs a bearer token of at least 16 characters");
  const files = await createFilesystemOperations(root, createExportFileTables());
  const authorization = digest(`Bearer ${token}`);
  const origins = new Set(allowOrigins);
  const allowedHeaders = ["authorization", "content-type", filesystemWriteHeader].join(", ");
  async function handle(request: IncomingMessage, response: ServerResponse) {
    response.setHeader("vary", "origin");
    const origin = request.headers.origin;
    if (origin && (origins.has("*") || origins.has(origin))) {
      response.setHeader("access-control-allow-origin", origin);
      response.setHeader("access-control-allow-headers", allowedHeaders);
      response.setHeader("access-control-allow-methods", "POST");
      response.setHeader("access-control-max-age", "600");
    }
    let reply;
    try {
      if (request.url !== "/v1/filesystem") throw new RequestError("ENOENT", "Unknown filesystem route", 404);
      if (request.method === "OPTIONS") return response.writeHead(204).end();
      if (request.method !== "POST") throw new RequestError("EINVAL", "Expected POST", 405);
      if (!timingSafeEqual(digest(request.headers.authorization ?? ""), authorization)) {
        throw new RequestError("EACCES", "A valid filesystem bearer token is required", 401);
      }
      const binaryWrite = request.headers["content-type"] === filesystemBytesType;
      const header = request.headers[filesystemWriteHeader];
      const writeArgs = binaryWrite ? (typeof header === "string" ? header : "null") : undefined;
      const body = parseRequest(await readBody(request, binaryWrite ? filesystemChunkBytes : maxBodyBytes), writeArgs);
      const result = await files.execute(body, undefined);
      reply = Buffer.isBuffer(result) ? { status: 200, binary: true, body: result } : json(200, { result: result ?? null });
    } catch (error) {
      reply = filesystemFailure(error);
    }
    if (reply.status === 413) response.setHeader("connection", "close");
    response.writeHead(reply.status, { "cache-control": "no-store", "content-type": reply.binary ? filesystemBytesType : "application/json",
      ...(reply.binary && { "content-length": reply.body.length }) });
    response.end(reply.body);
  }

  const server = tls ? createHttpsServer(tls, handle) : createHttpServer(handle);
  server.once("close", () => { void files.close(); });
  const disposeServer = server[Symbol.asyncDispose].bind(server);
  let closed: Promise<void> | undefined;
  return Object.assign(server, {
    [Symbol.asyncDispose]() {
      return closed ??= Promise.all([files.close(), ...(server.listening ? [disposeServer()] : [])]).then(() => {});
    },
  });
}
