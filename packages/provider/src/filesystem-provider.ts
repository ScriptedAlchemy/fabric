import { Buffer } from "node:buffer";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ServerOptions as TlsOptions } from "node:https";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { isAbsolute, parse, resolve } from "node:path";
import type { Fs, FsAttr, FsFile, FsSetAttr } from "@fabric/guest/filesystem";
import { decodeJsonText, filesystemBytesType, filesystemChunkBytes, filesystemWriteHeader, legacyFilesystemChunkBytes } from "@fabric/contract";
import { field, isRecord } from "@fabric/contract/wire";

interface ScopedAccess {
  route: string;
  credentialHeaders?: readonly string[];
  authorize(request: IncomingMessage): Promise<FilesystemAccess | undefined>;
}

export interface FilesystemAccess {
  readonly scope: string;
  readonly mode: "ro" | "rw";
  readonly expiresAt: number;
  readonly channel?: symbol;
}

export type FilesystemServerOptions = {
  root: string;
  allowOrigins?: readonly string[];
  tls?: TlsOptions;
} & ({ token: string; access?: never } | { token?: never; access: ScopedAccess });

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

function bytes(value: unknown) {
  if (Buffer.isBuffer(value)) return value;
  if (typeof value !== "string" || value.length > 4 * Math.ceil(legacyFilesystemChunkBytes / 3)) throw new RequestError("EINVAL", "Invalid write data");
  const decoded = Buffer.from(value, "base64");
  if (decoded.length > legacyFilesystemChunkBytes || decoded.toString("base64") !== value) throw new RequestError("EINVAL", "Invalid write data");
  return decoded;
}

function cacheAttributes(attr: FsAttr) {
  if (attr.type !== "file") return attr;
  const { dev, ino, size, mtimeMs, ctimeMs } = attr;
  // Keep the sub-millisecond precision of nodeFs's bigint stat conversion.
  // Atime changes on reads, so including it would invalidate useful pages.
  const readaheadVersion = digest(`${dev}:${ino}:${size}:${mtimeMs}:${ctimeMs}`).readUInt32LE(0) || 1;
  return { ...attr, version: 0, readaheadVersion };
}

function digest(value: string) {
  return createHash("sha256").update(value).digest();
}

export function filesystemAccessError(status: number, message: string) {
  return Object.assign(new Error(message), { status, code: "EACCES" });
}

export async function createFilesystemServer({ root, token, access, allowOrigins = [], tls }: FilesystemServerOptions) {
  if (!access && (typeof token !== "string" || token.length < 16)) throw new TypeError("A filesystem provider needs a bearer token of at least 16 characters");
  if (typeof root !== "string" || !isAbsolute(root)) throw new TypeError("A filesystem provider needs an absolute directory");
  const directory = await realpath(root);
  const identity = await lstat(directory, { bigint: true });
  if (!identity.isDirectory() || directory === parse(directory).root) throw new TypeError("Export a workspace directory");
  // The concrete Node filesystem implements these methods, which the generic Fs interface makes optional.
  const { nodeFs } = await import(/* webpackIgnore: true */ "@fabric/guest/filesystem");
  const fs = nodeFs(directory) as NodeFilesystem;
  const authorization = access ? undefined : digest(`Bearer ${token}`);
  const route = access?.route ?? "/v1/filesystem";
  const allowedHeaders = ["authorization", "content-type", filesystemWriteHeader, ...(access?.credentialHeaders ?? [])].join(", ");
  const origins = new Set(allowOrigins);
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
      const file = await open() as NodeFile;
      const handle = randomUUID();
      handles.set(handle, { file, lastUsed: Date.now(), tail: Promise.resolve(), access: permission });
      return { handle, writable: !!file.write, binary: true, chunkBytes: filesystemChunkBytes };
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
      const chunk = bytes(data);
      return file.write(integer(offset, Number.MAX_SAFE_INTEGER - chunk.length), chunk);
    },
    async fileGetattr(file) { return cacheAttributes(await file.getattr()); },
    fileSetattr(file, attr) { return file.setattr(attributes(attr)); },
    fsync(file) { return file.fsync(); },
  };

  function checkAccess(permission: FilesystemAccess | undefined, op: string) {
    if (stopping) throw new RequestError("ESHUTDOWN", "The filesystem provider is shutting down", 503);
    if (!permission) return;
    if (permission.expiresAt <= Date.now()) throw new RequestError("EACCES", "Mount grant has expired", 403);
    if (permission.mode === "ro" && !readOnlyOperations.has(op)) throw new RequestError("EROFS", "Mount grant is read-only", 403);
  }

  async function dispatch(body: unknown, permission: FilesystemAccess | undefined, binaryRead: boolean) {
    const { op, args } = object(body);
    if (typeof op !== "string" || !Array.isArray(args)) throw new RequestError("EINVAL", "Expected a filesystem operation and arguments");
    checkAccess(permission, op);
    if ((op === "open" || op === "create") && args.length === 2) {
      return withNamespace(async () => {
        await checkRoot();
        const path = await checkPath(args[0], { child: true });
        checkAccess(permission, op);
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
      if (op === "read") integer(rest[1], binaryRead ? filesystemChunkBytes : legacyFilesystemChunkBytes);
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

  async function execute(body: Buffer, binaryRead: boolean, writeArgs: string | undefined, permission: FilesystemAccess | undefined) {
    const result = await dispatch(parseRequest(body, writeArgs), permission, binaryRead);
    if (Buffer.isBuffer(result) && binaryRead) return { status: 200, binary: true, body: result };
    return json(200, { result: Buffer.isBuffer(result) ? result.toString("base64") : result ?? null });
  }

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
      if (request.url !== route) throw new RequestError("ENOENT", "Unknown filesystem route", 404);
      if (request.method === "OPTIONS") return response.writeHead(204).end();
      if (request.method !== "POST") throw new RequestError("EINVAL", "Expected POST", 405);
      const permission = await access?.authorize(request);
      if (access ? !permission : !authorization || !timingSafeEqual(digest(request.headers.authorization ?? ""), authorization)) {
        throw new RequestError("EACCES", access ? "A valid mount grant and job credential are required" : "A valid filesystem bearer token is required", 401);
      }
      const binaryWrite = request.headers["content-type"] === filesystemBytesType;
      const header = request.headers[filesystemWriteHeader];
      const writeArgs = binaryWrite ? (typeof header === "string" ? header : "null") : undefined;
      reply = await execute(await readBody(request, binaryWrite ? filesystemChunkBytes : maxBodyBytes),
        request.headers.accept === filesystemBytesType, writeArgs, permission);
    } catch (error) {
      reply = filesystemFailure(error);
    }
    if (reply.status === 413) response.setHeader("connection", "close");
    response.writeHead(reply.status, { "cache-control": "no-store", "content-type": reply.binary ? filesystemBytesType : "application/json",
      ...(reply.binary && { "content-length": reply.body.length }) });
    response.end(reply.body);
  }

  const server = tls ? createHttpsServer(tls, handle) : createHttpServer(handle);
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
  server.once("close", () => { void disposeFiles(); });
  const disposeServer = server[Symbol.asyncDispose].bind(server);
  let closed: Promise<void> | undefined;
  return Object.assign(server, {
    execute,
    async closeChannel(owner: symbol) {
      await Promise.allSettled([...handles].flatMap(([handle, entry]) => entry.access?.channel === owner ? [closeFile(handle)] : []));
    },
    [Symbol.asyncDispose]() {
      // Exports embed this handler in their provider's server and never listen on this server itself.
      return closed ??= Promise.all([disposeFiles(), ...(server.listening ? [disposeServer()] : [])]).then(() => {});
    },
    handleRequest(request: IncomingMessage, response: ServerResponse) {
      return handle(request, response);
    },
  });
}
