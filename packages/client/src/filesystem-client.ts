import { decodeJsonText, filesystemBytesType, filesystemChunkBytes, filesystemWriteHeader, legacyFilesystemChunkBytes, parseMountGrant } from "@fabric/contract";
import type { ExportName, JobId, MountGrant, ProviderId } from "@fabric/contract";
import type { Fs, FsAttr, FsDirEntry, FsOpenFlags, FsSetAttr, FsStatFs } from "unkernel";
import { field, isRecord } from "@fabric/contract/wire";

export interface FilesystemClientOptions {
  token: string;
  fetch?: FilesystemFetch;
  signal?: AbortSignal;
}

type BufferedFilesystemResponse = Pick<Response, "status" | "ok" | "headers" | "body" | "json"> & {
  readonly data: Uint8Array<ArrayBuffer>;
};

export type FilesystemFetch = (...args: Parameters<typeof globalThis.fetch>) => Promise<Response | BufferedFilesystemResponse>;

const utf8 = new TextDecoder();

/** A pinned transport has already received the whole body into owned bytes. */
export function bufferedFilesystemResponse(bytes: Uint8Array, status: number, headers: HeadersInit): BufferedFilesystemResponse {
  const data = bytes.buffer instanceof ArrayBuffer
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : Uint8Array.from(bytes);
  return { status, ok: status >= 200 && status < 300, headers: new Headers(headers), body: null, data,
    async json() {
      const decoded = decodeJsonText(utf8.decode(data));
      if (!decoded.ok) throw new SyntaxError(decoded.error.message);
      return decoded.value;
    } };
}

function filesystemError(code: string, message: string, cause?: unknown) {
  return Object.assign(new Error(message, { cause }), { code });
}

function encodeBytes(bytes: Uint8Array) {
  if (bytes.toBase64) return bytes.toBase64();
  let text = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    text += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(text);
}

function decodeBytes(value: unknown) {
  const text = result(value, (item): item is string => typeof item === "string");
  if (Uint8Array.fromBase64) return Uint8Array.fromBase64(text);
  return Uint8Array.from(atob(text), byte => byte.charCodeAt(0));
}

function result<T>(value: unknown, matches: (value: unknown) => value is T): T {
  if (!matches(value)) throw filesystemError("EPROTO", "Invalid filesystem provider result");
  return value;
}

function isEntry(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const { type, ino, dev } = value;
  return (type === "file" || type === "dir" || type === "symlink") &&
    [ino, dev].every(id => id === undefined || typeof id === "number" || typeof id === "string" || typeof id === "bigint");
}

function restoreInode(entry: Record<string, unknown>) {
  if (typeof entry.ino === "string") entry.ino = BigInt(entry.ino);
  if (typeof entry.dev === "string") entry.dev = BigInt(entry.dev);
  return entry;
}

function hasNumberFields(object: Record<string, unknown>, keys: readonly string[]) {
  return keys.every(key => object[key] === undefined || typeof object[key] === "number");
}

function isAttr(value: unknown): value is Record<string, unknown> & FsAttr {
  return isEntry(value) && [value.ino, value.dev].every(id => typeof id !== "string") &&
    hasNumberFields(value, ["mode", "size", "uid", "gid", "nlink", "atimeMs", "mtimeMs", "ctimeMs", "version"]) &&
    (value.readaheadVersion === undefined || (typeof value.readaheadVersion === "number" &&
      Number.isInteger(value.readaheadVersion) && value.readaheadVersion > 0 && value.readaheadVersion <= 0xffffffff));
}

function isDirEntry(value: unknown): value is Record<string, unknown> & FsDirEntry {
  return isEntry(value) && typeof value.name === "string" && [value.ino, value.dev].every(id => typeof id !== "string");
}

function attr(value: unknown) {
  return result(restoreInode(result(value, isEntry)), isAttr);
}

function dirEntries(value: unknown) {
  if (!Array.isArray(value)) throw filesystemError("EPROTO", "Invalid filesystem directory listing");
  return value.map((entry: unknown) => result(restoreInode(result(entry, isEntry)), isDirEntry));
}

function isStatFs(value: unknown): value is FsStatFs {
  return isRecord(value) && hasNumberFields(value, ["bsize", "blocks", "bfree", "bavail", "files", "ffree", "namelen"]);
}

function isHandle(value: unknown): value is { handle: string; writable: boolean; binary?: boolean; chunkBytes?: number } {
  return isRecord(value) && typeof value.handle === "string" && typeof value.writable === "boolean" &&
    (value.binary === undefined || typeof value.binary === "boolean") &&
    (value.chunkBytes === undefined || (value.binary === true && typeof value.chunkBytes === "number" &&
      Number.isSafeInteger(value.chunkBytes) && value.chunkBytes >= legacyFilesystemChunkBytes));
}

function isNumber(value: unknown): value is number { return typeof value === "number"; }
function isString(value: unknown): value is string { return typeof value === "string"; }
function acknowledge(value: unknown): void {
  if (value != null) throw filesystemError("EPROTO", "Invalid filesystem provider result");
}

/** An Unkernel Fs backed by a Fabric filesystem provider. */
export function openFilesystem(origin: string | URL, { token, fetch: fetcher = globalThis.fetch, signal: lifetime }: FilesystemClientOptions = { token: "" }) {
  if (typeof token !== "string" || !token) throw new TypeError("openFilesystem() needs the provider's bearer token");
  const base = new URL(origin);
  if (!["http:", "https:"].includes(base.protocol) || base.username || base.password) {
    throw new TypeError("Use an HTTP(S) filesystem provider URL");
  }
  if (!base.pathname.endsWith("/")) base.pathname += "/";
  const url = new URL("v1/filesystem", base);
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const handles = new Set<() => Promise<void>>();
  const opening = new Set<Promise<unknown>>();
  let closed = false;

  async function request(op: string, args: readonly unknown[], transfer?: "read" | Uint8Array<ArrayBuffer>): Promise<unknown> {
    // A cancelled job must stop pending I/O, while cleanup can still release
    // handles that were opened before cancellation.
    const timeout = AbortSignal.timeout(30_000);
    const signal = lifetime && op !== "closeFile" ? AbortSignal.any([lifetime, timeout]) : timeout;
    const binaryWrite = transfer instanceof Uint8Array;
    const cancelled = () => lifetime?.aborted && op !== "closeFile";
    let response;
    try {
      response = await fetcher(url, {
        method: "POST", credentials: "omit", redirect: "error", signal,
        headers: binaryWrite ? { ...headers, "content-type": filesystemBytesType, [filesystemWriteHeader]: JSON.stringify(args) }
          : transfer === "read" ? { ...headers, accept: filesystemBytesType } : headers,
        body: binaryWrite ? transfer : JSON.stringify({ op, args }),
      });
    } catch (cause) {
      if (cancelled()) throw filesystemError("ECANCELED", "Filesystem operation was cancelled", lifetime?.reason);
      throw filesystemError(signal.aborted ? "ETIMEDOUT" : "ENOTCONN", `Filesystem provider ${url.origin} is unreachable`, cause);
    }
    if (transfer === "read" && response.ok) {
      const declared = response.headers.get("content-length");
      const length = args[2];
      if (response.headers.get("content-type") !== filesystemBytesType || declared === null ||
          !/^\d+$/.test(declared) || typeof length !== "number" || Number(declared) > length) {
        await response.body?.cancel().catch(() => {});
        throw filesystemError("EPROTO", "Invalid filesystem byte response headers");
      }
      const bytes = "data" in response ? response.data
        : await response.arrayBuffer().then(buffer => new Uint8Array(buffer), () => undefined);
      if (cancelled()) throw filesystemError("ECANCELED", "Filesystem operation was cancelled", lifetime?.reason);
      if (!bytes || declared !== String(bytes.byteLength)) {
        throw filesystemError(signal.aborted ? "ETIMEDOUT" : "EPROTO", "Invalid filesystem byte response length");
      }
      return bytes;
    }
    const body: unknown = await response.json().catch(() => undefined);
    if (cancelled() && (op !== "open" && op !== "create" || !isRecord(body))) {
      throw filesystemError("ECANCELED", "Filesystem operation was cancelled", lifetime?.reason);
    }
    if (!response.ok) {
      const error = field(body, "error");
      const code = field(error, "code");
      const message = field(error, "message");
      throw filesystemError(typeof code === "string" ? code : response.status === 401 ? "EACCES" : "EIO",
        typeof message === "string" ? message : `Filesystem provider answered ${response.status}`);
    }
    if (!isRecord(body)) {
      throw filesystemError(signal.aborted ? "ETIMEDOUT" : "EPROTO", "Invalid filesystem provider response");
    }
    return body.result;
  }

  function checkOpen() {
    if (closed) throw filesystemError("EBADF", "Filesystem is closed");
    if (lifetime?.aborted) throw filesystemError("ECANCELED", "Filesystem operation was cancelled", lifetime.reason);
  }

  async function call(op: string, ...args: unknown[]) {
    checkOpen();
    return request(op, args);
  }

  async function openFile(op: "open" | "create", ...args: [string, FsOpenFlags | number]) {
    const pending = call(op, ...args).then(value => {
      const { handle, writable, binary, chunkBytes = legacyFilesystemChunkBytes } = result(value, isHandle);
      const transferLimit = Math.min(chunkBytes, filesystemChunkBytes);
      let closing: Promise<void> | undefined;
      let released = false;
      const fileRequest = (method: string, fileArgs: unknown[], transfer?: "read" | Uint8Array<ArrayBuffer>) => {
        if (released) throw filesystemError("EBADF", "File is closed");
        checkOpen();
        return request(method, [handle, ...fileArgs], transfer);
      };
      const fileCall = (method: string, ...fileArgs: unknown[]) => fileRequest(method, fileArgs);
      const close = () => {
        released = true;
        return closing ??= request("closeFile", [handle]).then(() => {
          handles.delete(close);
        }, error => {
          closing = undefined;
          throw error;
        });
      };
      handles.add(close);
      return {
        read: async (offset: number, length: number) => {
          const args = [offset, Math.min(length, transferLimit)];
          return binary
            ? result(await fileRequest("read", args, "read"), (data): data is Uint8Array<ArrayBuffer> => data instanceof Uint8Array)
            : decodeBytes(await fileRequest("read", args));
        },
        ...(writable && { write: async (offset: number, bytes: Uint8Array) => {
          const chunk = bytes.subarray(0, transferLimit);
          return result(await (binary ? fileRequest("write", [offset], chunk.slice())
            : fileCall("write", offset, encodeBytes(chunk))), isNumber);
        } }),
        getattr: async () => attr(await fileCall("fileGetattr")),
        setattr: async (attrs: FsSetAttr) => acknowledge(await fileCall("fileSetattr", attrs)),
        fsync: async () => acknowledge(await fileCall("fsync")),
        close,
      };
    });
    opening.add(pending);
    try {
      const file = await pending;
      if (closed) throw filesystemError("EBADF", "Filesystem is closed");
      if (lifetime?.aborted) {
        await file.close();
        throw filesystemError("ECANCELED", "Filesystem operation was cancelled", lifetime.reason);
      }
      return file;
    } finally {
      opening.delete(pending);
    }
  }

  return {
    getattr: async (path: string) => attr(await call("getattr", path)),
    readdir: async (path: string) => dirEntries(await call("readdir", path)),
    open: (path: string, flags: FsOpenFlags) => openFile("open", path, flags),
    create: (path: string, mode: number) => openFile("create", path, mode),
    mkdir: async (path: string, mode: number) => acknowledge(await call("mkdir", path, mode)),
    symlink: async (path: string, target: string) => acknowledge(await call("symlink", path, target)),
    readlink: async (path: string) => result(await call("readlink", path), isString),
    remove: async (path: string, dir: boolean) => acknowledge(await call("remove", path, dir)),
    rename: async (from: string, to: string) => acknowledge(await call("rename", from, to)),
    link: async (target: string, path: string) => acknowledge(await call("link", target, path)),
    setattr: async (path: string, attr: FsSetAttr) => acknowledge(await call("setattr", path, attr)),
    statfs: async () => result(await call("statfs"), isStatFs),
    async close() {
      closed = true;
      await Promise.allSettled(opening);
      const results = await Promise.allSettled(Array.from(handles, closeFile => closeFile()));
      const failed = results.find(result => result.status === "rejected");
      if (failed) throw failed.reason;
    },
  } satisfies Fs;
}

export interface SharedFilesystemOptions {
  readonly export: ExportName;
  readonly mode: MountGrant["mode"];
  readonly job: JobId;
  readonly exporter: ProviderId;
  readonly url: string;
  readonly fetch: FilesystemFetch;
  readonly signal?: AbortSignal;
}

export function openSharedFilesystem(value: unknown, expected: SharedFilesystemOptions) {
  const grant = parseMountGrant(value);
  if (!grant.ok) throw filesystemError("EINVAL", grant.error.message);
  const { url, token, expiresAt } = grant.value;
  if (grant.value.export !== expected.export || grant.value.mode !== expected.mode || grant.value.job !== expected.job ||
      grant.value.exporter !== expected.exporter || url !== expected.url) {
    throw filesystemError("EACCES", "Mount grant does not match the approved export and job");
  }
  if (expiresAt <= Date.now()) throw filesystemError("EACCES", "Mount grant has expired");
  const endpoint = new URL(url);
  if (endpoint.protocol !== "https:" && !(endpoint.protocol === "http:" && endpoint.hostname === "127.0.0.1")) {
    throw new TypeError("A remote filesystem share requires HTTPS");
  }
  if (typeof expected.fetch !== "function") throw new TypeError("A share mount needs an authenticated job adapter");
  return guardShare(openFilesystem(endpoint, { token, fetch: expected.fetch, ...(expected.signal && { signal: expected.signal }) }), grant.value.mode, expiresAt);
}

function guardShare(fs: Fs, mode: MountGrant["mode"], expiresAt: number): Fs {
  const expired = () => {
    if (expiresAt <= Date.now()) throw filesystemError("EACCES", "Mount grant has expired");
  };
  const writing = () => {
    expired();
    if (mode === "ro") throw filesystemError("EROFS", "Mount grant is read-only");
  };
  const present = <T>(value: T | undefined, name: string): T => {
    if (value === undefined) throw filesystemError("EIO", `The filesystem does not implement ${name}`);
    return value;
  };
  return {
    getattr: async path => { expired(); return fs.getattr(path); },
    readdir: async path => { expired(); return fs.readdir(path); },
    readlink: async path => { expired(); return present(fs.readlink, "readlink")(path); },
    statfs: async () => { expired(); return present(fs.statfs, "statfs")(); },
    open: async (path, flags) => {
      if (flags.write || flags.append || flags.truncate) writing();
      else expired();
      const file = await fs.open(path, flags);
      return {
        read: async (offset, length) => { expired(); return file.read(offset, length); },
        ...(file.getattr && { getattr: async () => { expired(); return file.getattr!(); } }),
        ...(file.setattr && { setattr: async attrs => { writing(); return file.setattr!(attrs); } }),
        ...(file.write && { write: async (offset, bytes) => { writing(); return file.write!(offset, bytes); } }),
        ...(file.fsync && { fsync: async () => { writing(); return file.fsync!(); } }),
        ...(file.close && { close: async () => { expired(); return file.close!(); } }),
      };
    },
    create: async (path, fileMode) => { writing(); return present(fs.create, "create")(path, fileMode); },
    mkdir: async (path, fileMode) => { writing(); return present(fs.mkdir, "mkdir")(path, fileMode); },
    symlink: async (path, target) => { writing(); return present(fs.symlink, "symlink")(path, target); },
    remove: async (path, dir) => { writing(); return present(fs.remove, "remove")(path, dir); },
    rename: async (from, to) => { writing(); return present(fs.rename, "rename")(from, to); },
    link: async (target, path) => { writing(); return present(fs.link, "link")(target, path); },
    setattr: async (path, attrs) => { writing(); return present(fs.setattr, "setattr")(path, attrs); },
    close: async () => fs.close?.(),
  };
}
