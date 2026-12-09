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
import { field, isRecord } from "@fabric/contract/wire";

export interface FilesystemAccess {
  readonly scope: string;
  readonly mode: "ro" | "rw";
  readonly expiresAt: number;
  readonly check?: () => void;
  readonly nextHandle?: () => number;
  readonly native?: NativeHandles;
}

export interface NativeHandles {
  register(handle: number, fd: number, writable: boolean): void;
  use<T>(handle: number, operation: (fd: number) => Promise<T>): Promise<T>;
  close(handle: number): Promise<void>;
}

export type FilesystemServerOptions = {
  root: string;
  allowOrigins?: readonly string[];
  tls?: TlsOptions;
  token: string;
};

type NodeFilesystem = Fs & Required<Pick<Fs, "create" | "mkdir" | "symlink" | "readlink" | "remove" | "rename" | "link" | "setattr" | "statfs">>;
type NodeFile = FsFile & Required<Pick<FsFile, "getattr" | "setattr" | "fsync" | "close">>;
type PathOp = (...args: unknown[]) => unknown;
type FileOp = (file: NodeFile, ...args: unknown[]) => unknown;

interface OpenHandle {
  file: NodeFile;
  lastUsed: number;
  tail: Promise<unknown>;
  access: FilesystemAccess | undefined;
  closing?: Promise<void>;
}

const readOnlyOperations = new Set(["getattr", "readdir", "open", "readlink", "statfs", "read", "fileGetattr", "closeFile"]);
const maxBodyBytes = 192 * 1024;
const handleTtlMs = 30 * 60 * 1000;
const maxHandles = 1024;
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

function cacheAttributes(attr: FsAttr) {
  const { dev, ino, size, mtimeMs, ctimeMs } = attr;
  // Keep the sub-millisecond precision of nodeFs's bigint stat conversion.
  // Atime changes on reads, so including it would invalidate useful pages.
  const version = digest(`${dev}:${ino}:${size}:${mtimeMs}:${ctimeMs}`).readUInt32LE(0) || 1;
  return { ...attr, version };
}

function nativeFile(native: NativeHandles, id: number, writable: boolean): NodeFile {
  const use = <T>(operation: (fd: number) => Promise<T>) => native.use(id, operation);
  const refuseData = async () => { throw new RequestError("EINVAL", "Open file data requires the native lane"); };
  return {
    read: refuseData,
    ...(writable && { write: refuseData }),
    close: () => native.close(id),
    fsync: () => use(descriptorSync),
    getattr: () => use(async fd => {
      const stat = await descriptorStat(fd);
      const ms = (ns: bigint) => Number(ns / 1_000_000n) + Number(ns % 1_000_000n) / 1_000_000;
      return { type: "file", dev: stat.dev, ino: stat.ino, mode: Number(stat.mode & 0o7777n), size: Number(stat.size),
        uid: Number(stat.uid), gid: Number(stat.gid), nlink: Number(stat.nlink), atimeMs: ms(stat.atimeNs),
        mtimeMs: ms(stat.mtimeNs), ctimeMs: ms(stat.ctimeNs) };
    }),
    setattr: attr => use(async fd => {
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

function digest(value: string) {
  return createHash("sha256").update(value).digest();
}

export function filesystemAccessError(status: number, message: string) {
  return Object.assign(new Error(message), { status, code: "EACCES" });
}

export async function createFilesystemOperations(root: string) {
  if (typeof root !== "string" || !isAbsolute(root)) throw new TypeError("A filesystem provider needs an absolute directory");
  const directory = await realpath(root);
  const identity = await lstat(directory, { bigint: true });
  if (!identity.isDirectory() || directory === parse(directory).root) throw new TypeError("Export a workspace directory");
  // The concrete Node filesystem implements these methods, which the generic Fs interface makes optional.
  const { nodeFs } = await import(/* webpackIgnore: true */ "@fabric/guest/filesystem");
  const fs = nodeFs(directory) as NodeFilesystem;
  const handles = new Map<string, OpenHandle>();
  let stopping = false;
  let opening = 0;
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

  async function openHandle(open: () => FsFile | Promise<FsFile>, permission: FilesystemAccess | undefined) {
    if (handles.size + opening >= maxHandles) throw new RequestError("EMFILE", "Too many open filesystem handles", 503);
    opening++;
    try {
      // Handles from nodeFs always implement metadata, sync and close.
      const id = permission?.nextHandle?.();
      const file = await open() as NodeFile;
      const handle = id === undefined ? randomUUID() : String(id);
      handles.set(handle, { file, lastUsed: Date.now(), tail: Promise.resolve(), access: permission });
      return { handle, writable: !!file.write };
    } finally {
      opening--;
    }
  }

  async function closeFile(handle: string) {
    const entry = handles.get(handle);
    if (!entry) return;
    return entry.closing ??= entry.tail.then(() => entry.file.close()).finally(() => handles.delete(handle));
  }

  const pathOps: Record<string, PathOp> = {
    async getattr(path) {
      const checkedPath = await checkPath(path);
      return cacheAttributes(await fs.getattr(checkedPath));
    },
    async readdir(path) {
      const checkedPath = await checkPath(path, { directory: true });
      return fs.readdir(checkedPath);
    },
    async mkdir(path, permissions) {
      const checkedPath = await checkPath(path, { child: true });
      return fs.mkdir(checkedPath, mode(permissions));
    },
    async symlink(path, target) {
      const checkedPath = await checkPath(path, { child: true });
      if (typeof target !== "string" || !target || target.includes("\0") || Buffer.byteLength(target) > 4096) {
        throw new RequestError("EINVAL", "Invalid symbolic link target");
      }
      return fs.symlink(checkedPath, target);
    },
    async readlink(path) {
      const checkedPath = await checkPath(path, { child: true });
      return fs.readlink(checkedPath);
    },
    async remove(path, dir) {
      const checkedPath = await checkPath(path, { child: true });
      return fs.remove(checkedPath, flag(dir));
    },
    async rename(from, to) {
      const checkedFrom = await checkPath(from, { child: true });
      const checkedTo = await checkPath(to, { child: true });
      return fs.rename(checkedFrom, checkedTo);
    },
    async link(target, path) {
      const checkedTarget = await checkPath(target, { child: true });
      const checkedPath = await checkPath(path, { child: true });
      return fs.link(checkedTarget, checkedPath);
    },
    async setattr(path, attr) {
      const checkedPath = await checkPath(path, { child: true });
      return fs.setattr(checkedPath, attributes(attr));
    },
    statfs() { return fs.statfs(); },
  };
  const exclusive = new Set(["rename", "remove", "symlink"]);
  const fileOps: Record<string, FileOp> = {
    async read(file, offset, length) {
      const count = integer(length, filesystemChunkBytes);
      const data = await file.read(integer(offset, Number.MAX_SAFE_INTEGER - count), count);
      return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    },
    write(file, offset, data) {
      if (!file.write) throw new RequestError("EBADF", "Handle is read-only");
      if (!Buffer.isBuffer(data)) throw new RequestError("EINVAL", "Expected a binary write body");
      return file.write(integer(offset, Number.MAX_SAFE_INTEGER - data.length), data);
    },
    async fileGetattr(file) { return cacheAttributes(await file.getattr()); },
    fileSetattr(file, attr) { return file.setattr(attributes(attr)); },
    fsync(file) { return file.fsync(); },
  };

  function checkAccess(permission: FilesystemAccess | undefined, op: string) {
    if (stopping) throw new RequestError("ESHUTDOWN", "The filesystem provider is shutting down", 503);
    if (!permission) return;
    permission.check?.();
    if (permission.expiresAt <= Date.now()) throw new RequestError("EACCES", "Mount grant has expired", 403);
    if (permission.mode === "ro" && !readOnlyOperations.has(op)) throw new RequestError("EROFS", "Mount grant is read-only", 403);
  }

  async function dispatch(body: unknown, permission: FilesystemAccess | undefined) {
    const { op, args } = object(body);
    if (typeof op !== "string" || !Array.isArray(args)) throw new RequestError("EINVAL", "Expected a filesystem operation and arguments");
    checkAccess(permission, op);
    if ((op === "open" || op === "create") && args.length === 2) {
      return withNamespace(async () => {
        await checkRoot();
        const path = await checkPath(args[0], { child: true });
        checkAccess(permission, op);
        if (permission?.native && permission.nextHandle) {
          if (handles.size + opening >= maxHandles) throw new RequestError("EMFILE", "Too many open filesystem handles", 503);
          const native = permission.native;
          const id = permission.nextHandle();
          const create = op === "create";
          const flags = create ? { read: true, write: true, truncate: false, append: false } : openFlags(args[1]);
          if (permission.mode === "ro" && (flags.write || flags.truncate || flags.append)) throw new RequestError("EROFS", "Mount grant is read-only", 403);
          const { O_RDONLY, O_WRONLY, O_RDWR, O_CREAT, O_EXCL, O_TRUNC, O_NOFOLLOW, O_NONBLOCK } = constants;
          const access = flags.write ? flags.read ? O_RDWR : O_WRONLY : O_RDONLY;
          const options = access | O_NOFOLLOW | O_NONBLOCK | (create ? O_CREAT | O_EXCL : flags.truncate ? O_TRUNC : 0);
          opening++;
          try {
            const descriptor = await open(resolve(directory, `.${path}`), options, create ? mode(args[1]) : undefined);
            try {
              checkAccess(permission, op);
              native.register(id, descriptor.fd, flags.write);
            } finally {
              await descriptor.close();
            }
            const handle = String(id);
            handles.set(handle, { file: nativeFile(native, id, flags.write), lastUsed: Date.now(), tail: Promise.resolve(), access: permission });
            return { handle, writable: flags.write };
          } finally {
            opening--;
          }
        }
        if (op === "create") return openHandle(() => fs.create(path, mode(args[1])), permission);
        const flags = openFlags(args[1]);
        if (permission?.mode === "ro" && (flags.write || flags.truncate || flags.append)) {
          throw new RequestError("EROFS", "Mount grant is read-only", 403);
        }
        return openHandle(() => fs.open(path, flags), permission);
      }, false);
    }
    const pathOp = Object.hasOwn(pathOps, op) ? pathOps[op] : undefined;
    if (pathOp && args.length === pathOp.length) {
      return withNamespace(async () => {
        await checkRoot();
        checkAccess(permission, op);
        return pathOp(...args);
      }, exclusive.has(op));
    }
    const [handle, ...rest]: unknown[] = args;
    const entry = typeof handle === "string" ? handles.get(handle) : undefined;
    if (entry && entry.access?.scope !== permission?.scope) throw new RequestError("EBADF", "Unknown or expired file handle");
    if (op === "closeFile" && args.length === 1 && typeof handle === "string") return closeFile(handle);
    const fileOp = Object.hasOwn(fileOps, op) ? fileOps[op] : undefined;
    if (fileOp && args.length === fileOp.length) {
      if (!entry || entry.closing) throw new RequestError("EBADF", "Unknown or expired file handle");
      entry.lastUsed = Date.now();
      const run = entry.tail.then(() => {
        checkAccess(permission, op);
        return fileOp(entry.file, ...rest);
      });
      entry.tail = run.catch(() => {});
      return run;
    }
    throw new RequestError("EINVAL", "Invalid filesystem operation or arguments");
  }

  const timer = setInterval(() => {
    const cutoff = Date.now() - handleTtlMs;
    for (const [handle, entry] of handles) {
      if (entry.lastUsed <= cutoff || (entry.access && entry.access.expiresAt <= Date.now())) {
        void closeFile(handle).catch(() => {});
      }
    }
  }, 60 * 1000);
  timer.unref();
  let disposed: Promise<void> | undefined;
  function disposeFiles() {
    stopping = true;
    clearInterval(timer);
    // Namespace operations can still be opening handles. Wait before taking the final handle list.
    return disposed ??= Promise.all([namespaceTail, ...namespaceReaders]).then(async () => {
      await Promise.allSettled([...handles.keys()].map(closeFile));
    });
  }
  return {
    execute: dispatch,
    async closeScope(scope: string) {
      await Promise.allSettled([...handles].flatMap(([handle, entry]) => entry.access?.scope === scope ? [closeFile(handle)] : []));
    },
    close: disposeFiles,
  };
}

export async function createFilesystemServer({ root, token, allowOrigins = [], tls }: FilesystemServerOptions) {
  if (typeof token !== "string" || token.length < 16) throw new TypeError("A filesystem provider needs a bearer token of at least 16 characters");
  const files = await createFilesystemOperations(root);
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
    async handleRequest(request: IncomingMessage, response: ServerResponse) { await handle(request, response); },
    [Symbol.asyncDispose]() {
      return closed ??= Promise.all([files.close(), ...(server.listening ? [disposeServer()] : [])]).then(() => {});
    },
  });
}
