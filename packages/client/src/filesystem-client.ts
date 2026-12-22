import { filesystemBytesType, filesystemChunkBytes, filesystemWriteHeader } from "@fabric/contract";
import type { GuestReceipt } from "@fabric/contract";
import { newUnboundMountName } from "@fabric/contract/peer";
import type { FileCreator } from "@fabric/contract/peer";
import type { Fs, FsAttr, FsDirEntry, FsFile, FsOpenFlags, FsSetAttr, FsStatFs } from "unkernel";

export interface FsLockRequest { type: 0 | 1 | 2; block: boolean; start: number; length: number; procId: number; clientId?: string }
export interface FsGetLockResult { type: 0 | 1 | 2; start: number; length: number; procId: number; clientId: string }
import { field, isRecord } from "@fabric/contract/wire";

export interface FilesystemClientOptions {
  token: string;
  fetch?: FilesystemFetch;
  signal?: AbortSignal;
}

export type FilesystemFetch = typeof globalThis.fetch;

export interface FilesystemPayloadAccumulator {
  addRead(bytes: number): void;
  addWrite(bytes: number): void;
  snapshot(): NonNullable<GuestReceipt["filesystem"]> | undefined;
}

export function createFilesystemPayloadAccumulator(): FilesystemPayloadAccumulator {
  let readBytes = 0n;
  let writeBytes = 0n;
  let available = true;
  const maximum = BigInt(Number.MAX_SAFE_INTEGER);
  function add(total: bigint, bytes: number): bigint {
    if (!Number.isSafeInteger(bytes) || bytes < 0) {
      available = false;
      return total;
    }
    const next = total + BigInt(bytes);
    if (next > maximum) available = false;
    return next;
  }
  return {
    addRead(bytes) { readBytes = add(readBytes, bytes); },
    addWrite(bytes) { writeBytes = add(writeBytes, bytes); },
    snapshot() {
      return available && readBytes <= maximum && writeBytes <= maximum
        ? { readBytes: Number(readBytes), writeBytes: Number(writeBytes) }
        : undefined;
    },
  };
}

function filesystemError(code: string, message: string, cause?: unknown) {
  return Object.assign(new Error(message, { cause }), { code });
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
    hasNumberFields(value, ["mode", "size", "uid", "gid", "nlink", "atimeMs", "mtimeMs", "ctimeMs"]) &&
    typeof value.version === "number" && Number.isInteger(value.version) && value.version > 0 && value.version <= 0xffffffff;
}

function isDirEntry(value: unknown): value is Record<string, unknown> & FsDirEntry {
  return isEntry(value) && typeof value.name === "string" && [value.ino, value.dev].every(id => typeof id !== "string");
}

function dirEntries(value: unknown) {
  if (!Array.isArray(value)) throw filesystemError("EPROTO", "Invalid filesystem directory listing");
  return value.map((entry: unknown) => result(restoreInode(result(entry, isEntry)), isDirEntry));
}

function isStatFs(value: unknown): value is FsStatFs {
  return isRecord(value) && hasNumberFields(value, ["bsize", "blocks", "bfree", "bavail", "files", "ffree", "namelen"]);
}

function isHandle(value: unknown): value is { handle: string; writable: boolean; attr?: unknown } {
  return isRecord(value) && typeof value.handle === "string" && typeof value.writable === "boolean";
}

/**
 * The 9P server takes these optional calls, when a backend has them, to resolve a walk and to open a file with its
 * attributes in one exchange each with the export owner instead of one per name and two per open.
 */
export interface CompoundFs extends Fs {
  walk(path: string, names: string[]): Promise<FsAttr[]>;
  openAttr(path: string, flags: FsOpenFlags): Promise<{ file: FsFile; attr: FsAttr }>;
}

function isWriteCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isLockResult(value: unknown): value is { status: 0 | 1 } {
  return isRecord(value) && (value.status === 0 || value.status === 1);
}

function isGetLock(value: unknown): value is FsGetLockResult {
  return isRecord(value) && (value.type === 0 || value.type === 1 || value.type === 2) &&
    [value.start, value.length, value.procId].every(number => typeof number === "number" && Number.isSafeInteger(number) && number >= 0) && typeof value.clientId === "string";
}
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
      const bytes = await response.arrayBuffer().then(buffer => new Uint8Array(buffer), () => undefined);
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

  const names = new WeakMap<object, string>();
  return filesystemFromOperations(request, lifetime, { mountName(mount) {
    let name = names.get(mount);
    if (!name) names.set(mount, name = newUnboundMountName());
    return name;
  } });
}

export type FilesystemOperation = (op: string, args: readonly unknown[], transfer?: "read" | Uint8Array<ArrayBuffer>) => Promise<unknown>;

export interface FilesystemOperationsOptions {
  /**
   * Names each of this filesystem's mounts to an owner that holds no grant for them, from
   * newUnboundMountName(). Without it a mapping claim carries no mount name, which is what an owner that knows
   * its mounts by their grants requires.
   */
  readonly mountName?: (mount: object) => string;
  /** Counts completed payloads for one job across all of its mounts. */
  readonly payloads?: FilesystemPayloadAccumulator;
}

export function filesystemFromOperations(request: FilesystemOperation, lifetime?: AbortSignal,
  { mountName, payloads }: FilesystemOperationsOptions = {}) {
  const handles = new Set<() => Promise<void>>();
  const opening = new Set<Promise<unknown>>();
  let closed = false;

  function checkOpen() {
    if (closed) throw filesystemError("EBADF", "Filesystem is closed");
    if (lifetime?.aborted) throw filesystemError("ECANCELED", "Filesystem operation was cancelled", lifetime.reason);
  }

  // Only an export that records guest owners shows one, and its attributes always do. Exporters built before that refuse
  // a creator, and every creation follows a look at its directory.
  let recordsCreators = false;
  function attr(value: unknown) {
    const attributes = result(restoreInode(result(value, isEntry)), isAttr);
    recordsCreators ||= attributes.uid !== undefined;
    return attributes;
  }
  const creator = ({ uid, gid }: FileCreator = {}): [FileCreator?] =>
    recordsCreators && (uid !== undefined || gid !== undefined) ? [{ ...(uid !== undefined && { uid }), ...(gid !== undefined && { gid }) }] : [];

  async function call(op: string, ...args: unknown[]) {
    checkOpen();
    return request(op, args);
  }

  async function openFile(op: "open" | "create", ...args: [string, FsOpenFlags | number, ({ append: boolean } & FileCreator)?]) {
    const pending = call(op, ...args).then(value => {
      const { handle, writable, attr: opened } = result(value, isHandle);
      // An open answers the attributes of the descriptor it opened; a create answers none.
      const attributes = op === "open" ? attr(opened) : undefined;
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
      const file = {
        read: async (offset: number, length: number) => {
          const maximum = Math.min(length, filesystemChunkBytes);
          const args = [offset, maximum];
          const data = result(await fileRequest("read", args, "read"),
            (value): value is Uint8Array<ArrayBuffer> => value instanceof Uint8Array);
          if (data.byteLength > maximum) throw filesystemError("EPROTO", "Invalid filesystem read length");
          payloads?.addRead(data.byteLength);
          return data;
        },
        ...(writable && { write: async (offset: number, bytes: Uint8Array) => {
          const chunk = bytes.slice(0, filesystemChunkBytes);
          const reply = await fileRequest("write", [offset], chunk);
          if (!isWriteCount(reply) || reply > chunk.byteLength) {
            throw filesystemError("EPROTO", "Invalid filesystem write count");
          }
          const written = reply;
          payloads?.addWrite(written);
          return written;
        } }),
        getattr: async () => attr(await fileCall("fileGetattr")),
        setattr: async (attrs: FsSetAttr) => acknowledge(await fileCall("fileSetattr", attrs)),
        fsync: async () => acknowledge(await fileCall("fsync")),
        lock: async (request: FsLockRequest) => result(await fileCall("lockFile", request), isLockResult),
        claimMapping: async ({ mount, cache }: { mount: object; cache: number }) =>
          result(await fileCall("claimMapping", mountName ? { cache, mount: mountName(mount) } : { cache }), isLockResult),
        getLock: async (request: Omit<FsLockRequest, "type" | "block"> & { type: 0 | 1 }) =>
          result(await fileCall("getLock", request), isGetLock),
        close,
      };
      return { file, attr: attributes };
    });
    opening.add(pending);
    try {
      const opened = await pending;
      if (closed) throw filesystemError("EBADF", "Filesystem is closed");
      if (lifetime?.aborted) {
        await opened.file.close();
        throw filesystemError("ECANCELED", "Filesystem operation was cancelled", lifetime.reason);
      }
      return opened;
    } finally {
      opening.delete(pending);
    }
  }

  return {
    getattr: async (path: string) => attr(await call("getattr", path)),
    walk: async (path: string, names: string[]) => {
      const walked = await call("walk", path, names);
      if (!Array.isArray(walked) || walked.length < 1 || walked.length > names.length) {
        throw filesystemError("EPROTO", "Invalid filesystem walk result");
      }
      return walked.map(attr);
    },
    readdir: async (path: string) => dirEntries(await call("readdir", path)),
    open: async (path: string, flags: FsOpenFlags) => (await openFile("open", path, flags)).file,
    openAttr: async (path: string, flags: FsOpenFlags) => {
      const { file, attr } = await openFile("open", path, flags);
      if (!attr) throw filesystemError("EPROTO", "Invalid filesystem provider result");
      return { file, attr };
    },
    create: async (path: string, mode: number, options?: { append?: boolean } & FileCreator) =>
      (await openFile("create", path, mode, { append: options?.append === true, ...creator(options)[0] })).file,
    mkdir: async (path: string, mode: number, owner?: FileCreator) => acknowledge(await call("mkdir", path, mode, ...creator(owner))),
    symlink: async (path: string, target: string, owner?: FileCreator) => acknowledge(await call("symlink", path, target, ...creator(owner))),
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
  } satisfies CompoundFs;
}
