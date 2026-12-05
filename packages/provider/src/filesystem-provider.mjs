import { Buffer } from "node:buffer";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { isAbsolute, parse, resolve } from "node:path";
import { nodeFs } from "unkernel/node";

const route = "/v1/filesystem";
const chunkBytes = 128 * 1024;
const maxBodyBytes = 192 * 1024;
const handleTtlMs = 30 * 60 * 1000;
const maxHandles = 1024;

class RequestError extends Error {
  constructor(code, message = code, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function json(response, status, body) {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(body, (_, value) => typeof value === "bigint" ? value.toString() : value));
}

async function readRequest(request) {
  const tooLarge = () => new RequestError("E2BIG", "Filesystem request exceeds the size limit", 413);
  if (Number(request.headers["content-length"]) > maxBodyBytes) throw tooLarge();
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > maxBodyBytes) throw tooLarge();
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    throw new RequestError("EINVAL", "Expected a JSON request");
  }
}

function integer(value, limit = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < 0 || value > limit) throw new RequestError("EINVAL", "Invalid integer");
  return value;
}

function flag(value) {
  if (typeof value !== "boolean") throw new RequestError("EINVAL", "Expected a boolean flag");
  return value;
}

function object(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new RequestError("EINVAL", "Expected an object");
  return value;
}

function mode(value) {
  // Guest permission changes must not introduce setuid or setgid bits on the host.
  return integer(value, 0o7777) & 0o1777;
}

function attributes(value) {
  const { mode: permissions, size, atimeMs, mtimeMs } = object(value);
  const result = {};
  if (permissions !== undefined) result.mode = mode(permissions);
  if (size !== undefined) result.size = integer(size);
  for (const [name, time] of Object.entries({ atimeMs, mtimeMs })) {
    if (time === undefined) continue;
    if (!Number.isFinite(time)) throw new RequestError("EINVAL", "Invalid file timestamp");
    result[name] = time;
  }
  return result;
}

function openFlags(value) {
  const { read, write, truncate, append } = object(value);
  const flags = { read: flag(read), write: flag(write), truncate: flag(truncate), append: flag(append) };
  if ((!flags.read && !flags.write) || (flags.truncate && !flags.write)) throw new RequestError("EINVAL", "Invalid open flags");
  return flags;
}

function bytes(value) {
  if (typeof value !== "string" || value.length > 4 * Math.ceil(chunkBytes / 3)) throw new RequestError("EINVAL", "Invalid write data");
  const decoded = Buffer.from(value, "base64");
  if (decoded.length > chunkBytes || decoded.toString("base64") !== value) throw new RequestError("EINVAL", "Invalid write data");
  return decoded;
}

function cacheAttributes(attr) {
  return attr.type === "file" ? { ...attr, version: 0 } : attr;
}

function digest(value) {
  return createHash("sha256").update(value).digest();
}

export async function createFilesystemServer({ root, token, allowOrigins = [], tls }) {
  if (typeof token !== "string" || token.length < 16) throw new TypeError("A filesystem provider needs a bearer token of at least 16 characters");
  if (typeof root !== "string" || !isAbsolute(root)) throw new TypeError("A filesystem provider needs an absolute directory");
  const directory = await realpath(root);
  const identity = await lstat(directory, { bigint: true });
  if (!identity.isDirectory() || directory === parse(directory).root) throw new TypeError("Export a workspace directory");
  const fs = nodeFs(directory);
  const authorization = digest(`Bearer ${token}`);
  const origins = new Set(allowOrigins);
  const handles = new Map();
  let opening = 0;
  let namespaceTail = Promise.resolve();
  const namespaceReaders = new Set();

  async function checkRoot() {
    const current = await lstat(directory, { bigint: true });
    if (current.ino !== identity.ino || current.dev !== identity.dev) throw new RequestError("ESTALE", "Workspace root changed");
  }

  async function checkPath(path, { child = false, directory: expectDirectory = false } = {}) {
    if (typeof path !== "string" || !path.startsWith("/") || path.includes("\0") || Buffer.byteLength(path) > 4096) {
      throw new RequestError("EINVAL", "Invalid workspace path");
    }
    if (path === "/") {
      if (child) throw new RequestError("EBUSY", "Operation requires a child of the workspace root");
      return;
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
  }

  function withNamespace(operation, exclusive) {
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

  async function openHandle(open) {
    if (handles.size + opening >= maxHandles) throw new RequestError("EMFILE", "Too many open filesystem handles", 503);
    opening++;
    try {
      const file = await open();
      const handle = randomUUID();
      handles.set(handle, { file, lastUsed: Date.now(), tail: Promise.resolve() });
      return { handle, writable: !!file.write };
    } finally {
      opening--;
    }
  }

  async function closeFile(handle) {
    const entry = handles.get(handle);
    if (!entry) return;
    return entry.closing ??= entry.tail.then(() => entry.file.close()).finally(() => handles.delete(handle));
  }

  const pathOps = {
    async getattr(path) {
      await checkPath(path);
      return cacheAttributes(await fs.getattr(path));
    },
    async readdir(path) {
      await checkPath(path, { directory: true });
      return fs.readdir(path);
    },
    async open(path, flags) {
      await checkPath(path, { child: true });
      return openHandle(() => fs.open(path, openFlags(flags)));
    },
    async create(path, permissions) {
      await checkPath(path, { child: true });
      return openHandle(() => fs.create(path, mode(permissions)));
    },
    async mkdir(path, permissions) {
      await checkPath(path, { child: true });
      return fs.mkdir(path, mode(permissions));
    },
    async symlink(path, target) {
      await checkPath(path, { child: true });
      if (typeof target !== "string" || !target || target.includes("\0") || Buffer.byteLength(target) > 4096) {
        throw new RequestError("EINVAL", "Invalid symbolic link target");
      }
      return fs.symlink(path, target);
    },
    async readlink(path) {
      await checkPath(path, { child: true });
      return fs.readlink(path);
    },
    async remove(path, dir) {
      await checkPath(path, { child: true });
      return fs.remove(path, flag(dir));
    },
    async rename(from, to) {
      await checkPath(from, { child: true });
      await checkPath(to, { child: true });
      return fs.rename(from, to);
    },
    async link(target, path) {
      await checkPath(target, { child: true });
      await checkPath(path, { child: true });
      return fs.link(target, path);
    },
    async setattr(path, attr) {
      await checkPath(path, { child: true });
      return fs.setattr(path, attributes(attr));
    },
    statfs() { return fs.statfs(); },
  };
  const exclusive = new Set(["rename", "remove", "symlink"]);
  const fileOps = {
    async read(file, offset, length) {
      integer(length, chunkBytes);
      const data = await file.read(integer(offset, Number.MAX_SAFE_INTEGER - length), length);
      return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("base64");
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

  async function dispatch(body) {
    const { op, args } = object(body);
    if (typeof op !== "string" || !Array.isArray(args)) throw new RequestError("EINVAL", "Expected a filesystem operation and arguments");
    if (Object.hasOwn(pathOps, op) && args.length === pathOps[op].length) {
      return withNamespace(async () => {
        await checkRoot();
        return pathOps[op](...args);
      }, exclusive.has(op));
    }
    if (op === "closeFile" && args.length === 1 && typeof args[0] === "string") return closeFile(args[0]);
    if (Object.hasOwn(fileOps, op) && args.length === fileOps[op].length) {
      const [handle, ...rest] = args;
      const entry = handles.get(handle);
      if (!entry || entry.closing) throw new RequestError("EBADF", "Unknown or expired file handle");
      entry.lastUsed = Date.now();
      const run = entry.tail.then(() => fileOps[op](entry.file, ...rest));
      entry.tail = run.catch(() => {});
      return run;
    }
    throw new RequestError("EINVAL", "Invalid filesystem operation or arguments");
  }

  async function handle(request, response) {
    response.setHeader("vary", "origin");
    const origin = request.headers.origin;
    if (origin && (origins.has("*") || origins.has(origin))) {
      response.setHeader("access-control-allow-origin", origin);
      response.setHeader("access-control-allow-headers", "authorization, content-type");
      response.setHeader("access-control-allow-methods", "POST");
      response.setHeader("access-control-max-age", "600");
    }
    try {
      if (request.url !== route) throw new RequestError("ENOENT", "Unknown filesystem route", 404);
      if (request.method === "OPTIONS") return response.writeHead(204).end();
      if (request.method !== "POST") throw new RequestError("EINVAL", "Expected POST", 405);
      if (!timingSafeEqual(digest(request.headers.authorization ?? ""), authorization)) {
        throw new RequestError("EACCES", "A valid filesystem bearer token is required", 401);
      }
      const result = await dispatch(await readRequest(request));
      json(response, 200, { result: result ?? null });
    } catch (error) {
      const code = typeof error.code === "string" && /^E[A-Z0-9]+$/.test(error.code) ? error.code : "EIO";
      const status = error instanceof RequestError ? error.status : 500;
      if (status === 413) response.setHeader("connection", "close");
      json(response, status, { error: { code, message: error instanceof RequestError ? error.message : code } });
    }
  }

  const server = tls ? createHttpsServer(tls, handle) : createHttpServer(handle);
  const timer = setInterval(() => {
    const cutoff = Date.now() - handleTtlMs;
    for (const [handle, entry] of handles) {
      if (entry.lastUsed <= cutoff) void closeFile(handle).catch(() => {});
    }
  }, 60 * 1000);
  timer.unref();
  server.once("close", () => {
    clearInterval(timer);
    for (const handle of handles.keys()) void closeFile(handle).catch(() => {});
  });
  return server;
}
