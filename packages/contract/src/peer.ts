import { artifactPathAt, parseMountGrant } from "./capabilities.ts";
import { parseJobId, sha256At } from "./identifiers.ts";
import { parseJob, parseJobEvent, parseJobOutcome } from "./jobs.ts";
import type { Job, JobId, JobOutcome, JobStatusEvent, MountGrant, ParseResult } from "./types.ts";
import { arrayAt, decodeJsonText, fail, literalAt, ok, onlyFields, recordAt, stringAt } from "./validation.ts";
import { isRecord } from "./wire.ts";
import { parseSpanJob } from "./span.ts";
import type { SpanJob } from "./span.ts";

/** Peer frame header. All integers on the wire are unsigned and little-endian. */
export const peerHeaderBytes = 88;
export const peerTagOffset = 72;
export const peerSmallBytes = 64 * 1024;
export const peerBulkBytes = 1024 * 1024;
const peerFilesystemPageHeaderBytes = 4;
export const peerFilesystemPageBytes = peerSmallBytes - peerFilesystemPageHeaderBytes;
export const peerFileErrors = ["EIO", "EACCES", "EROFS", "EBADF", "EINVAL", "ENOENT", "ENOSPC", "ETIMEDOUT", "ECANCELED"] as const;

export const peerOperation = { read: 1, echo: 2, close: 3, truncate: 4, write: 5,
  mount: 16, filesystem: 17, unmount: 18, reset: 19, path: 20, application: 21, artifactOpen: 22, artifactClose: 23, job: 24, jobEvent: 25,
  filesystemPageRelease: 26, spanLink: 27, update: 28, pathRecall: 29 } as const;
export type PeerOperation = (typeof peerOperation)[keyof typeof peerOperation];

/**
 * How long a mount may use a directory or missing name it remembers, from when it sent the request that found it. A mount
 * frame's `requested` carries it, or 0 from a mount that remembers none and needs no recall. An owner that will recall the
 * mount answers `mountRecalls`, and one from before recalls answers null, so the mount then remembers nothing.
 */
export const mountPathCacheMs = 1000;
export const mountRecalls = "recalls";

const nameChanges = new Set(["create", "mkdir", "symlink", "remove", "rename", "link", "setattr"]);
/** Whether an operation can change what another mount remembers: a name, or a directory's attributes. */
export function isMountNameChange(op: unknown) {
  return typeof op === "string" && nameChanges.has(op);
}

const pathCodes = { getattr: 1, fileGetattr: 2, open: 3, closeFile: 4, readdir: 5, walk: 6, lockFile: 7, getLock: 8, claimMapping: 9 } as const;
const paths = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const pathBytes = new TextEncoder();
/** The most names one walk resolves, as in one 9P Twalk. */
export const peerWalkNames = 16;
export const peerLockTypes = { read: 0, write: 1, unlock: 2 } as const;
export const peerLockStatus = { success: 0, blocked: 1 } as const;
export const peerLockWireBytes = 28;
export const peerMappingClaimWireBytes = 12;

/** The number a guest gives one of its page caches, from 1. A mount has one for each inode it holds of a file. */
export function isPeerMappingCache(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 0xffffffff;
}

/**
 * Names one mount of a filesystem client the owner holds no grant for, such as one reached with a bearer token
 * alone. Peer mounts never carry it: there the owner knows each mount by the grant its handles belong to.
 */
export function newUnboundMountName(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");
}

export function isUnboundMountName(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{32}$/.test(value);
}

export interface PeerLockRequest {
  readonly type: 0 | 1 | 2;
  readonly block: boolean;
  readonly start: number;
  readonly length: number;
  readonly procId: number;
}

function lockHandle(value: unknown) {
  if (typeof value !== "string" || !/^[1-9][0-9]{0,9}$/.test(value) || Number(value) > 0xffffffff) {
    throw new TypeError("Invalid peer path handle");
  }
  return Number(value);
}

function lockRequest(value: unknown): PeerLockRequest {
  if (!isRecord(value)) throw new TypeError("Invalid peer lock request");
  const type = value.type;
  const block = value.block;
  const start = value.start;
  const length = value.length;
  const procId = value.procId;
  if (type !== 0 && type !== 1 && type !== 2) throw new TypeError("Invalid peer lock type");
  if (typeof block !== "boolean") throw new TypeError("Invalid peer lock flags");
  if (typeof start !== "number" || !Number.isSafeInteger(start) || start < 0) throw new TypeError("Invalid peer lock start");
  if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0 || (length > 0 && length - 1 > Number.MAX_SAFE_INTEGER - start)) throw new TypeError("Invalid peer lock length");
  if (typeof procId !== "number" || !Number.isInteger(procId) || procId < 0 || procId > 0xffffffff) throw new TypeError("Invalid peer lock process");
  return { type, block, start, length, procId };
}

export function isPeerPathOperation(op: unknown): op is keyof typeof pathCodes {
  return typeof op === "string" && Object.hasOwn(pathCodes, op);
}

export function peerPathCanPage(body: Uint8Array) {
  return body[0] === pathCodes.readdir;
}

/** A name a walk may resolve: one component, not `.` or `..`. */
export function isPeerWalkName(name: unknown): name is string {
  return typeof name === "string" && name !== "" && name !== "." && name !== ".." && !name.includes("/") && !name.includes("\0") &&
    pathBytes.encode(name).length <= 255;
}

/**
 * A walk names a directory and the names to resolve below it, one after another. The wire carries the joined path and
 * how many of its last components to resolve.
 */
export function encodePeerPath(op: string, args: readonly unknown[]) {
  if (!isPeerPathOperation(op)) return undefined;
  const code = pathCodes[op];
  if (code === 2 || code === 4) {
    const handle = lockHandle(args[0]);
    if (args.length !== 1) throw new TypeError("Invalid peer path arguments");
    const body = new Uint8Array(6);
    body[0] = code;
    new DataView(body.buffer).setUint32(2, handle, true);
    return body;
  }
  if (code === 7 || code === 8) {
    if (args.length !== 2) throw new TypeError("Invalid peer lock arguments");
    const handle = lockHandle(args[0]);
    const value = args[1];
    if (!isRecord(value)) throw new TypeError("Invalid peer lock request");
    const lock = lockRequest(code === 7 ? value : { ...value, block: false });
    if (code === 8 && lock.type === 2) throw new TypeError("Invalid peer lock query");
    const body = new Uint8Array(peerLockWireBytes);
    const view = new DataView(body.buffer);
    body[0] = code;
    body[1] = lock.type;
    body[2] = lock.block ? 1 : 0;
    view.setUint32(4, handle, true);
    view.setBigUint64(8, BigInt(lock.start), true);
    view.setBigUint64(16, BigInt(lock.length), true);
    view.setUint32(24, lock.procId, true);
    return body;
  }
  if (code === 9) {
    const claim = args.length === 2 && isRecord(args[1]) ? args[1] : undefined;
    const { cache, ...unknown } = claim ?? {};
    if (!isPeerMappingCache(cache) || Object.keys(unknown).length) throw new TypeError("Invalid peer mapping claim");
    const body = new Uint8Array(peerMappingClaimWireBytes);
    const view = new DataView(body.buffer);
    body[0] = code;
    view.setUint32(4, lockHandle(args[0]), true);
    view.setUint32(8, cache, true);
    return body;
  }
  if (args.length !== (code === 3 || code === 6 ? 2 : 1) || typeof args[0] !== "string") throw new TypeError("Invalid peer path arguments");
  let text = args[0];
  let count = 0;
  if (code === 6) {
    const names = args[1];
    if (!Array.isArray(names) || names.length < 1 || names.length > peerWalkNames || !names.every(isPeerWalkName)) {
      throw new TypeError("Invalid peer walk names");
    }
    text = `${text === "/" ? "" : text}/${names.join("/")}`;
    count = names.length;
  }
  const path = pathBytes.encode(text);
  if (path.length > 4096) throw new TypeError("Invalid workspace path");
  const body = new Uint8Array(path.length + 2);
  body[0] = code;
  body[1] = count;
  if (code === 3) {
    const flags = args[1];
    if (flags === null || typeof flags !== "object") throw new TypeError("Invalid open flags");
    for (const [bit, name] of ["read", "write", "truncate", "append"].entries()) {
      const value: unknown = Reflect.get(flags, name);
      if (typeof value !== "boolean") throw new TypeError("Invalid open flags");
      if (value) body[1] = (body[1] ?? 0) | (1 << bit);
    }
  }
  body.set(path, 2);
  return body;
}

export function decodePeerPath(body: Uint8Array) {
  const [code, flags = 0] = body;
  if (body.length < 2 || body.length > 4098 || (code !== 3 && code !== 6 && code !== 7 && code !== 8 && flags)) throw new TypeError("Invalid peer path command");
  if (code === 2 || code === 4) {
    if (body.length !== 6) throw new TypeError("Invalid peer path handle");
    const id = new DataView(body.buffer, body.byteOffset).getUint32(2, true);
    if (!id) throw new TypeError("Invalid peer path handle");
    return { op: code === 2 ? "fileGetattr" : "closeFile", args: [String(id)] };
  }
  if (code === 7 || code === 8) {
    if (body.length !== peerLockWireBytes) throw new TypeError("Invalid peer lock frame");
    const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
    const type = body[1];
    if ((type !== 0 && type !== 1 && type !== 2) || (code === 8 && (type === 2 || body[2] !== 0)) || body[2]! > 1 || body[3] !== 0) throw new TypeError("Invalid peer lock request");
    const id = view.getUint32(4, true);
    if (!id) throw new TypeError("Invalid peer path handle");
    const start = view.getBigUint64(8, true);
    const length = view.getBigUint64(16, true);
    if (start > BigInt(Number.MAX_SAFE_INTEGER) || length > BigInt(Number.MAX_SAFE_INTEGER) ||
        (length > 0n && start + length - 1n > BigInt(Number.MAX_SAFE_INTEGER))) throw new TypeError("Peer lock range is too large");
    const procId = view.getUint32(24, true);
    const range = { start: Number(start), length: Number(length), procId };
    return code === 7
      ? { op: "lockFile", args: [String(id), { ...range, type, block: body[2] === 1 }] }
      : { op: "getLock", args: [String(id), { ...range, type }] };
  }
  if (code === 9) {
    const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
    if (body.length !== peerMappingClaimWireBytes || body[2] !== 0 || body[3] !== 0) throw new TypeError("Invalid peer mapping claim");
    const id = view.getUint32(4, true);
    const cache = view.getUint32(8, true);
    if (!id || !cache) throw new TypeError("Invalid peer mapping claim");
    return { op: "claimMapping", args: [String(id), { cache }] };
  }
  const path = paths.decode(body.subarray(2));
  if (code === 1 || code === 5) return { op: code === 1 ? "getattr" : "readdir", args: [path] };
  if (code === 6) {
    const parts = path.split("/");
    if (parts[0] !== "" || flags < 1 || flags > peerWalkNames || parts.length - 1 < flags) throw new TypeError("Invalid peer walk command");
    const names = parts.slice(parts.length - flags);
    if (!names.every(isPeerWalkName)) throw new TypeError("Invalid peer walk command");
    return { op: "walk", args: [`/${parts.slice(1, parts.length - flags).join("/")}`, names] };
  }
  if (code !== 3 || flags > 15) throw new TypeError("Invalid peer path command");
  return { op: "open", args: [path, { read: !!(flags & 1), write: !!(flags & 2), truncate: !!(flags & 4), append: !!(flags & 8) }] };
}

const pathAttributeDecimals = ["size", "nlink", "atimeMs", "mtimeMs", "ctimeMs"] as const;

// Native and JavaScript decimal printers can spell the same binary64 value differently.
// The strict JSON decoder checks the spelling of number tokens, so these fields carry text.
function encodePeerPathAttributes(attributes: Record<string, unknown>) {
  const { version: _version, ...record } = attributes;
  for (const name of pathAttributeDecimals) record[name] = String(record[name]);
  return record;
}

export function decodePeerPathAttributes(attributes: Record<string, unknown>) {
  const record = { ...attributes };
  for (const name of pathAttributeDecimals) {
    const text = record[name];
    if (typeof text !== "string" || !/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(text)) {
      throw new TypeError("Invalid peer path attribute");
    }
    const value = Number(text);
    if (!Number.isFinite(value)) throw new TypeError("Invalid peer path attribute");
    record[name] = value;
  }
  return record;
}

function attributesOf(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError("Invalid peer path attributes");
  return { ...value };
}

/**
 * The attributes in a path command's result: getattr and fileGetattr answer them, open answers them for the descriptor it
 * opened beside its handle, and walk answers one set for each name it resolved, at least one and at most as many as it was given.
 */
export function encodePeerPathResult(op: string, value: unknown) {
  if (op === "getattr" || op === "fileGetattr") return encodePeerPathAttributes(attributesOf(value));
  if (op === "open") {
    const opened = attributesOf(value);
    return { ...opened, attr: encodePeerPathAttributes(attributesOf(opened.attr)) };
  }
  if (op === "walk" && Array.isArray(value)) return value.map(item => encodePeerPathAttributes(attributesOf(item)));
  return value;
}

export function decodePeerOpened(value: unknown) {
  const { handle, writable, attr, ...rest } = attributesOf(value);
  if (Object.keys(rest).length || typeof handle !== "string" || typeof writable !== "boolean") throw new TypeError("Invalid peer open result");
  return { handle, writable, attr: decodePeerPathAttributes(attributesOf(attr)) };
}

export function decodePeerWalk(value: unknown, names: number) {
  if (!Array.isArray(value) || value.length < 1 || value.length > names) throw new TypeError("Invalid peer walk result");
  return value.map(item => decodePeerPathAttributes(attributesOf(item)));
}

/** Directory entry counts are bounded by the filesystem byte budget, independently of control documents. */
export function parsePeerFilesystemReply(bytes: Uint8Array) {
  if (bytes.byteLength > peerBulkBytes) return fail("$", "invalid-value", "Peer filesystem reply exceeds its size limit.");
  let text: string;
  try { text = paths.decode(bytes); }
  catch { return fail("$", "invalid-value", "Invalid UTF-8 peer filesystem reply."); }
  // Each JSON value consumes at least one byte. Keep depth/strict-number checks, without a lower entry-count ceiling.
  const decoded = decodeJsonText(text, { maxBytes: peerBulkBytes, maxNodes: peerBulkBytes });
  return decoded.ok ? recordAt(decoded.value, "$") : decoded;
}

export function encodePeerFilesystemPage(ticket: number, body: Uint8Array): Uint8Array<ArrayBuffer> {
  if (!Number.isInteger(ticket) || ticket < 0 || ticket > 0xffffffff || body.byteLength > peerFilesystemPageBytes ||
      (ticket !== 0 && body.byteLength !== peerFilesystemPageBytes)) throw new RangeError("Invalid peer filesystem page");
  const bytes = new Uint8Array(peerFilesystemPageHeaderBytes + body.byteLength);
  new DataView(bytes.buffer).setUint32(0, ticket, true);
  bytes.set(body, peerFilesystemPageHeaderBytes);
  return bytes;
}

export function decodePeerFilesystemPage(bytes: Uint8Array) {
  if (bytes.byteLength < peerFilesystemPageHeaderBytes || bytes.byteLength > peerSmallBytes) {
    throw new RangeError("Invalid peer filesystem page length");
  }
  const ticket = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true);
  if (ticket && bytes.byteLength !== peerSmallBytes) throw new RangeError("Incomplete peer filesystem page");
  return { ticket, body: bytes.subarray(peerFilesystemPageHeaderBytes) };
}

export interface PeerHeader {
  readonly sequence: bigint;
  readonly request: bigint;
  readonly offset: bigint;
  readonly serviceNs: bigint;
  readonly readNs: bigint;
  readonly verifyNs: bigint;
  readonly stream: number;
  readonly handle: number;
  readonly length: number;
  readonly requested: number;
  readonly error: number;
  readonly operation: PeerOperation;
  readonly direction: 0 | 1;
  readonly tag: Uint8Array;
}

export function isPeerFilesystemPageRelease(frame: Pick<PeerHeader, "stream" | "handle" | "offset" | "requested">, length: number) {
  return frame.stream !== 0 && frame.handle !== 0 && frame.offset === 0n && frame.requested === 0 && length === 0;
}

const maxUint64 = (1n << 64n) - 1n;
const maxOffset = (1n << 63n) - 1n;

function operation(value: number): value is PeerOperation {
  return (value >= peerOperation.read && value <= peerOperation.write) ||
    (value >= peerOperation.mount && value <= peerOperation.pathRecall);
}

function validate(header: PeerHeader) {
  if (header.sequence < 1n || header.sequence > maxUint64 || header.request < 1n || header.request > maxUint64 ||
      header.offset < 0n || header.offset > maxOffset ||
      [header.serviceNs, header.readNs, header.verifyNs].some(value => value < 0n || value > maxUint64) ||
      [header.stream, header.handle, header.error].some(value => !Number.isInteger(value) || value < 0 || value > 0xffffffff) ||
      [header.length, header.requested].some(value => !Number.isInteger(value) || value < 0 || value > peerBulkBytes) ||
      !operation(header.operation) || (header.direction !== 0 && header.direction !== 1) ||
      (header.operation === peerOperation.filesystemPageRelease && !isPeerFilesystemPageRelease(header, header.length)) ||
      header.tag.byteLength !== peerHeaderBytes - peerTagOffset) throw new RangeError("Invalid peer frame header");
}

export function encodePeerHeader(header: PeerHeader): Uint8Array<ArrayBuffer> {
  validate(header);
  const bytes = new Uint8Array(peerHeaderBytes);
  const view = new DataView(bytes.buffer);
  view.setBigUint64(0, header.sequence, true);
  view.setBigUint64(8, header.request, true);
  view.setBigUint64(16, header.offset, true);
  view.setBigUint64(24, header.serviceNs, true);
  view.setBigUint64(32, header.readNs, true);
  view.setBigUint64(40, header.verifyNs, true);
  view.setUint32(48, header.stream, true);
  view.setUint32(52, header.handle, true);
  view.setUint32(56, header.length, true);
  view.setUint32(60, header.requested, true);
  view.setUint32(64, header.error, true);
  view.setUint8(68, header.operation);
  view.setUint8(69, header.direction);
  bytes.set(header.tag, peerTagOffset);
  return bytes;
}

export function decodePeerHeader(bytes: Uint8Array): PeerHeader {
  if (bytes.byteLength !== peerHeaderBytes) throw new RangeError("Invalid peer frame header length");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const code = view.getUint8(68);
  const direction = view.getUint8(69);
  if (!operation(code) || (direction !== 0 && direction !== 1) || view.getUint16(70) !== 0) {
    throw new RangeError("Invalid peer frame operation, direction or flags");
  }
  const header: PeerHeader = {
    sequence: view.getBigUint64(0, true), request: view.getBigUint64(8, true), offset: view.getBigUint64(16, true),
    serviceNs: view.getBigUint64(24, true), readNs: view.getBigUint64(32, true), verifyNs: view.getBigUint64(40, true),
    stream: view.getUint32(48, true), handle: view.getUint32(52, true), length: view.getUint32(56, true),
    requested: view.getUint32(60, true), error: view.getUint32(64, true), operation: code, direction,
    tag: new Uint8Array(bytes.subarray(peerTagOffset)),
  };
  validate(header);
  return header;
}


export function parsePeerArtifactRequest(bytes: Uint8Array) {
  const record = jsonRecord(bytes, peerSmallBytes, "Peer artifact request");
  if (!record.ok) return record;
  const extra = onlyFields(record.value, ["release", "path"], "$");
  if (extra) return extra;
  const release = sha256At(record.value.release, "$.release");
  if (!release.ok) return release;
  const path = artifactPathAt(record.value.path, "$.path");
  return path.ok ? ok({ release: release.value, path: path.value }) : path;
}

export function encodePeerArtifact(handle: number, bytes: number) {
  if (!Number.isInteger(handle) || handle < 1 || handle > 0xffffffff || !Number.isSafeInteger(bytes) || bytes < 0) {
    throw new TypeError("Invalid peer artifact descriptor");
  }
  const body = new Uint8Array(12);
  const view = new DataView(body.buffer);
  view.setUint32(0, handle, true);
  view.setBigUint64(4, BigInt(bytes), true);
  return body;
}

export function decodePeerArtifact(body: Uint8Array) {
  if (body.byteLength !== 12) throw new TypeError("Invalid peer artifact descriptor length");
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  const handle = view.getUint32(0, true);
  const bytes = view.getBigUint64(4, true);
  if (!handle || bytes > BigInt(Number.MAX_SAFE_INTEGER)) throw new TypeError("Invalid peer artifact descriptor");
  return { handle, bytes: Number(bytes) };
}

/** Job call handles. Input and EOF use the submitter's original job stream. */
export const peerJobControl = { start: 0, cancel: 1, input: 2, endInput: 3 } as const;

export interface PeerJobWriter {
  /** Writes are delivered in call order. Borrowed bytes must stay stable until the write settles. */
  write(bytes: Uint8Array): Promise<void>;
  /** Orders EOF after earlier writes and closes the writer to later calls. */
  end(): Promise<void>;
}

export const peerJobInputErrors = ["JobStdinUnavailable", "JobStdinClosed", "JobStdinWindowFull", "InvalidJobInput"] as const;
export type PeerJobInputError = (typeof peerJobInputErrors)[number];

export function jobInputError(name: PeerJobInputError) {
  const messages = {
    JobStdinUnavailable: "The job did not request streaming stdin",
    JobStdinClosed: "The job's stdin has closed",
    JobStdinWindowFull: "The job stdin window is full",
    InvalidJobInput: "Invalid peer job input control",
  };
  return Object.assign(new Error(messages[name]), { name });
}

export const jobInputWindowBytes = 1024 * 1024;
/** Writes a writer accepts before the earliest settles. */
export const jobInputWrites = 32;
const maxInputSequence = 0xffffffff;
export type PeerJobInput = { sequence: number } & ({ data: Uint8Array } | { end: true });

export function encodePeerJobInput(input: PeerJobInput) {
  if (!Number.isInteger(input.sequence) || input.sequence < 1 || input.sequence > maxInputSequence) throw jobInputError("InvalidJobInput");
  const offset = BigInt(input.sequence);
  if ("end" in input) return { handle: peerJobControl.endInput, offset, body: new Uint8Array(0) };
  if (!input.data.byteLength || input.data.byteLength > peerBulkBytes) throw jobInputError("InvalidJobInput");
  return { handle: peerJobControl.input, offset, body: input.data };
}

export function parsePeerJobInput(handle: number, offset: bigint, body: Uint8Array): ParseResult<PeerJobInput> {
  if (offset >= 1n && offset <= BigInt(maxInputSequence)) {
    const sequence = Number(offset);
    if (handle === peerJobControl.input && body.byteLength && body.byteLength <= peerBulkBytes) return ok({ sequence, data: body });
    if (handle === peerJobControl.endInput && !body.byteLength) return ok({ sequence, end: true });
  }
  return fail("$", "invalid-value", "Invalid peer job input control.");
}

type InputWrite = { data?: Uint8Array; offset: number; remaining: number; done: PromiseWithResolvers<void> };

/**
 * Orders input operations and sends up to one window of packets before their ordered acknowledgements. Writes that
 * queue while every frame is in flight share the next frame, so small writes can still fill the window.
 */
export function jobInputWriter(signal: AbortSignal, frameBytes: number, frameLimit: number,
  send: (input: PeerJobInput) => Promise<void>): PeerJobWriter {
  const queued: InputWrite[] = [];
  const writes = new Set<InputWrite>();
  let bytes = 0, activeBytes = 0, activeFrames = 0, sent = 0, acknowledged = 0;
  let ending = false, closed = false, large = false;
  const aborted = () => close(jobInputError("JobStdinClosed"));
  function close(error: unknown) {
    closed = true;
    signal.removeEventListener("abort", aborted);
    for (const write of writes) write.done.reject(error);
    writes.clear();
    queued.length = 0;
  }
  signal.addEventListener("abort", aborted, { once: true });
  if (signal.aborted) aborted();

  function pump() {
    while (!closed && queued.length && activeFrames < frameLimit) {
      const parts: { write: InputWrite; data: Uint8Array }[] = [];
      let size = 0;
      for (let write = queued[0]; write?.data;) {
        const take = Math.min(write.data.length - write.offset, frameBytes - size, jobInputWindowBytes - activeBytes - size);
        if (!take) break;
        parts.push({ write, data: write.data.subarray(write.offset, write.offset + take) });
        write.offset += take;
        size += take;
        if (write.offset < write.data.length) break;
        queued.shift();
        write = queued[0];
      }
      const eof = !parts.length && !queued[0]!.data ? queued.shift() : undefined;
      if (!parts.length && !eof) return;
      let chunk = parts[0]?.data;
      if (parts.length > 1) {
        chunk = new Uint8Array(size);
        let at = 0;
        for (const part of parts) {
          chunk.set(part.data, at);
          at += part.data.length;
        }
      }
      const sequence = ++sent;
      activeFrames++;
      activeBytes += size;
      void send(chunk ? { sequence, data: chunk } : { sequence, end: true }).then(() => {
        if (closed) return;
        if (sequence !== ++acknowledged) throw jobInputError("InvalidJobInput");
        activeFrames--;
        activeBytes -= size;
        bytes -= size;
        for (const { write, data } of parts) {
          write.remaining -= data.length;
          if (write.remaining) continue;
          writes.delete(write);
          if (write.data!.length > jobInputWindowBytes) large = false;
          write.done.resolve();
        }
        if (eof) {
          writes.delete(eof);
          eof.done.resolve();
          close(jobInputError("JobStdinClosed"));
        } else pump();
      }).catch(error => { if (!closed) close(error); });
    }
  }

  function submit(data?: Uint8Array) {
    const length = data?.length ?? 0;
    const done = Promise.withResolvers<void>();
    const write = { ...(data && { data }), offset: 0, remaining: length, done };
    queued.push(write);
    writes.add(write);
    bytes += length;
    pump();
    return done.promise;
  }
  return {
    async write(data) {
      if (closed || ending) throw jobInputError("JobStdinClosed");
      if (!data.length) return;
      // A sole large write already belongs to the caller. Slice its transport window as credit returns.
      if (large || writes.size >= jobInputWrites || (writes.size > 0 && bytes + data.length > jobInputWindowBytes)) {
        throw jobInputError("JobStdinWindowFull");
      }
      large = data.length > jobInputWindowBytes;
      return submit(data);
    },
    async end() {
      if (closed || ending) throw jobInputError("JobStdinClosed");
      ending = true;
      return submit();
    },
  };
}

/**
 * Write every chunk of `source` and then EOF, keeping as many writes in flight as the writer accepts, so a link's
 * round trip is paid once per window rather than once per chunk. The source must not reuse a chunk it has yielded.
 */
export async function pipeJobInput(source: AsyncIterable<Uint8Array>, writer: PeerJobWriter) {
  const inflight: { done: Promise<void>; bytes: number }[] = [];
  let bytes = 0;
  for await (const chunk of source) {
    if (!chunk.length) continue;
    while (inflight.length && (inflight.length >= jobInputWrites || bytes + chunk.length > jobInputWindowBytes)) {
      const settled = inflight.shift()!;
      await settled.done;
      bytes -= settled.bytes;
    }
    const done = writer.write(chunk);
    // A failure surfaces when its turn is awaited, or with the first earlier failure.
    done.catch(() => {});
    inflight.push({ done, bytes: chunk.length });
    bytes += chunk.length;
  }
  await Promise.all([...inflight.map(write => write.done), writer.end()]);
}

export function encodePeerJobInputReply(error?: PeerJobInputError) {
  return error === undefined ? new Uint8Array(0) : jobText.encode(error);
}

export function parsePeerJobInputReply(body: Uint8Array): ParseResult<PeerJobInputError | undefined> {
  if (!body.byteLength) return ok(undefined);
  try { return literalAt(paths.decode(body), peerJobInputErrors, "$"); }
  catch { return fail("$", "invalid-value", "A peer job input reply must be UTF-8."); }
}

/** A guest or workspace job submitted on a peer session. The grant belongs to the session's TLS identity. */
export interface PeerJobStart {
  readonly kind: "guest" | "workspace";
  readonly id: JobId;
  readonly grant: string;
  readonly job: Job;
  readonly mountGrants: readonly MountGrant[];
  readonly stdin?: true;
  readonly span?: SpanJob;
}

export interface PeerJobRefusal {
  readonly status: number;
  readonly name: string;
  readonly message: string;
  readonly host: string;
}

export type PeerJobReply = { readonly admitted: true } | { readonly refused: PeerJobRefusal };

const jobText = new TextEncoder();

function jsonRecord(bytes: Uint8Array, limit: number, what: string) {
  if (bytes.byteLength > limit) return fail("$", "invalid-value", `${what} exceeds its size limit.`);
  let text: string;
  try { text = paths.decode(bytes); }
  catch { return fail("$", "invalid-value", `${what} must be UTF-8.`); }
  const decoded = decodeJsonText(text);
  return decoded.ok ? recordAt(decoded.value, "$") : decoded;
}

export function encodePeerJobStart(start: PeerJobStart) {
  const bytes = jobText.encode(JSON.stringify(start));
  if (bytes.byteLength > peerBulkBytes) throw new RangeError("A peer job submission takes at most 1 MiB");
  return bytes;
}

export function parsePeerJobStart(bytes: Uint8Array): ParseResult<PeerJobStart> {
  const record = jsonRecord(bytes, peerBulkBytes, "Peer job submission");
  if (!record.ok) return record;
  const extra = onlyFields(record.value, ["kind", "id", "grant", "job", "mountGrants", "stdin", "span"], "$");
  if (extra) return extra;
  const kind = literalAt(record.value.kind, ["guest", "workspace"] as const, "$.kind");
  if (!kind.ok) return kind;
  const id = parseJobId(record.value.id);
  if (!id.ok) return id;
  const grant = stringAt(record.value.grant, "$.grant");
  if (!grant.ok) return grant;
  if (!/^[A-Za-z0-9_-]{43}$/.test(grant.value)) return fail("$.grant", "invalid-value", "Expected a membership grant.");
  const job = parseJob(record.value.job);
  if (!job.ok) return job;
  const { stdin } = record.value;
  if (stdin !== undefined && (stdin !== true || kind.value !== "guest" || job.value.isolation !== "guest" || job.value.input !== undefined)) {
    return fail("$.stdin", "invalid-value", "Streaming stdin needs a guest job without one-shot input.");
  }
  const span = record.value.span === undefined ? undefined : parseSpanJob(record.value.span);
  if (span && !span.ok) return span;
  if (span && (!stdin || !span.value.jobs.some(member => member.job === id.value))) {
    return fail("$.span", "invalid-value", "A Span member needs streaming stdin and its own job in the roster.");
  }
  const list = arrayAt(record.value.mountGrants, "$.mountGrants");
  if (!list.ok) return list;
  const mountGrants: MountGrant[] = [];
  for (const value of list.value) {
    const grant = parseMountGrant(value);
    if (!grant.ok) return grant;
    mountGrants.push(grant.value);
  }
  return ok({ kind: kind.value, id: id.value, grant: grant.value, job: job.value, mountGrants,
    ...(stdin && { stdin }), ...(span && { span: span.value }) });
}

export function encodePeerJobReply(reply: PeerJobReply) {
  return jobText.encode(JSON.stringify(reply));
}

export function parsePeerJobReply(bytes: Uint8Array): ParseResult<PeerJobReply> {
  const record = jsonRecord(bytes, peerSmallBytes, "Peer job reply");
  if (!record.ok) return record;
  if (record.value.admitted === true) {
    const extra = onlyFields(record.value, ["admitted"], "$");
    return extra ?? ok({ admitted: true });
  }
  const extra = onlyFields(record.value, ["refused"], "$");
  if (extra) return extra;
  const refused = recordAt(record.value.refused, "$.refused");
  if (!refused.ok) return refused;
  const fields = onlyFields(refused.value, ["status", "name", "message", "host"], "$.refused");
  if (fields) return fields;
  const { status } = refused.value;
  if (typeof status !== "number" || !Number.isInteger(status) || status < 400 || status > 599) {
    return fail("$.refused.status", "invalid-value", "Expected a refusal status.");
  }
  const name = stringAt(refused.value.name, "$.refused.name", true);
  if (!name.ok) return name;
  const message = stringAt(refused.value.message, "$.refused.message");
  if (!message.ok) return message;
  const host = stringAt(refused.value.host, "$.refused.host", true);
  if (!host.ok) return host;
  return ok({ refused: { status, name: name.value, message: message.value, host: host.value } });
}

/** What a provider sends a job's submitter, in order. Output bytes travel unencoded. */
export type PeerJobRecord =
  | { readonly kind: "event"; readonly event: JobStatusEvent }
  | { readonly kind: "output"; readonly stream: "stdout" | "stderr"; readonly data: Uint8Array }
  | { readonly kind: "outcome"; readonly outcome: JobOutcome };

const recordCodes = { event: 1, stdout: 2, stderr: 3, outcome: 4, outcomePart: 5 } as const;
const peerJobRecordHeaderBytes = 5;
const pieceBytes = peerBulkBytes - peerJobRecordHeaderBytes;
/** An outcome carries up to 1,048,576 characters of each stream, which JSON may escape to six bytes each. */
const outcomeBytes = 16 * peerBulkBytes;

/** One record's share of a frame: an output piece, an event, or a piece of an outcome too large for one frame. */
export interface PeerJobPiece {
  readonly code: number;
  readonly body: Uint8Array;
}

/** Split a record into pieces that each fit one frame with its header. */
export function peerJobPieces(record: PeerJobRecord): PeerJobPiece[] {
  if (record.kind === "event") return [{ code: recordCodes.event, body: jobText.encode(JSON.stringify(record.event)) }];
  const body = record.kind === "output" ? record.data : jobText.encode(JSON.stringify(record.outcome));
  const code = record.kind === "output" ? recordCodes[record.stream] : recordCodes.outcome;
  if (body.byteLength <= pieceBytes) return [{ code, body }];
  const pieces: PeerJobPiece[] = [];
  for (let offset = 0; offset < body.byteLength; offset += pieceBytes) {
    const last = offset + pieceBytes >= body.byteLength;
    pieces.push({ code: record.kind === "output" || last ? code : recordCodes.outcomePart, body: body.subarray(offset, offset + pieceBytes) });
  }
  return pieces;
}

export const peerJobPieceBytes = (piece: PeerJobPiece) => peerJobRecordHeaderBytes + piece.body.byteLength;

/** Pieces for one jobEvent call. The caller keeps a batch within one bulk frame. */
export function encodePeerJobPieces(pieces: readonly PeerJobPiece[]) {
  const size = pieces.reduce((sum, piece) => sum + peerJobPieceBytes(piece), 0);
  if (size > peerBulkBytes) throw new RangeError("Peer job records exceed one frame");
  const bytes = new Uint8Array(size);
  const view = new DataView(bytes.buffer);
  let offset = 0;
  for (const { code, body } of pieces) {
    bytes[offset] = code;
    view.setUint32(offset + 1, body.byteLength, true);
    bytes.set(body, offset + peerJobRecordHeaderBytes);
    offset += peerJobRecordHeaderBytes + body.byteLength;
  }
  return bytes;
}

/** Reads one job's jobEvent bodies in order, joining an outcome that spans several. */
export function peerJobRecordReader() {
  let parts: Uint8Array[] = [];
  let partBytes = 0;
  return (bytes: Uint8Array): ParseResult<PeerJobRecord[]> => {
    const records: PeerJobRecord[] = [];
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let offset = 0; offset < bytes.byteLength;) {
      const path = `$[${records.length}]`;
      if (bytes.byteLength - offset < peerJobRecordHeaderBytes) return fail(path, "invalid-value", "Truncated peer job record.");
      const code = bytes[offset];
      const length = view.getUint32(offset + 1, true);
      const start = offset + peerJobRecordHeaderBytes;
      if (length > bytes.byteLength - start) return fail(path, "invalid-value", "Truncated peer job record.");
      let body = bytes.subarray(start, start + length);
      offset = start + length;
      if (code === recordCodes.stdout || code === recordCodes.stderr) {
        records.push({ kind: "output", stream: code === recordCodes.stdout ? "stdout" : "stderr", data: body });
        continue;
      }
      if (code === recordCodes.outcomePart || (code === recordCodes.outcome && parts.length)) {
        // The encoder fills every piece but the last, so a short leading piece is not a split outcome.
        if (code === recordCodes.outcomePart && body.byteLength !== pieceBytes) return fail(path, "invalid-value", "A partial peer job outcome must fill its piece.");
        partBytes += body.byteLength;
        if (partBytes > outcomeBytes) return fail(path, "invalid-value", "A peer job outcome exceeds its size limit.");
        parts.push(body.slice());
        if (code === recordCodes.outcomePart) continue;
        body = new Uint8Array(partBytes);
        let at = 0;
        for (const part of parts) {
          body.set(part, at);
          at += part.byteLength;
        }
        parts = [];
        partBytes = 0;
      }
      if (code !== recordCodes.event && code !== recordCodes.outcome) return fail(path, "invalid-value", "Unknown peer job record.");
      let text: string;
      try { text = paths.decode(body); }
      catch { return fail(path, "invalid-value", "A peer job record must be UTF-8."); }
      const decoded = decodeJsonText(text);
      if (!decoded.ok) return decoded;
      if (code === recordCodes.event) {
        const event = parseJobEvent(decoded.value);
        if (!event.ok) return event;
        records.push({ kind: "event", event: event.value });
      } else {
        const outcome = parseJobOutcome(decoded.value);
        if (!outcome.ok) return outcome;
        records.push({ kind: "outcome", outcome: outcome.value });
      }
    }
    return ok(records);
  };
}
