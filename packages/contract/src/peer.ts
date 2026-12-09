import { artifactPathAt } from "./capabilities.ts";
import { sha256At } from "./identifiers.ts";
import { decodeJsonText, fail, ok, onlyFields, recordAt } from "./validation.ts";

/** Peer frame header. All integers on the wire are unsigned and little-endian. */
export const peerHeaderBytes = 88;
export const peerTagOffset = 72;
export const peerSmallBytes = 64 * 1024;
export const peerBulkBytes = 1024 * 1024;
const peerFilesystemPageHeaderBytes = 4;
export const peerFilesystemPageBytes = peerSmallBytes - peerFilesystemPageHeaderBytes;
export const peerFileErrors = ["EIO", "EACCES", "EROFS", "EBADF", "EINVAL", "ENOENT", "ENOSPC", "ETIMEDOUT", "ECANCELED"] as const;

export const peerOperation = { read: 1, echo: 2, close: 3, truncate: 4, write: 5,
  mount: 16, filesystem: 17, unmount: 18, reset: 19, path: 20, application: 21, artifactOpen: 22, artifactClose: 23 } as const;
export type PeerOperation = (typeof peerOperation)[keyof typeof peerOperation];

const pathCodes = { getattr: 1, fileGetattr: 2, open: 3, closeFile: 4, readdir: 5 } as const;
const paths = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const pathBytes = new TextEncoder();

export function isPeerPathOperation(op: unknown): op is keyof typeof pathCodes {
  return typeof op === "string" && Object.hasOwn(pathCodes, op);
}

export function encodePeerPath(op: string, args: readonly unknown[]) {
  if (!isPeerPathOperation(op)) return undefined;
  const code = pathCodes[op];
  if (code === 2 || code === 4) {
    const handle = args[0];
    if (args.length !== 1 || typeof handle !== "string" || !/^[1-9][0-9]{0,9}$/.test(handle) || Number(handle) > 0xffffffff) {
      throw new TypeError("Invalid peer path handle");
    }
    const body = new Uint8Array(6);
    body[0] = code;
    new DataView(body.buffer).setUint32(2, Number(handle), true);
    return body;
  }
  if (args.length !== (code === 3 ? 2 : 1) || typeof args[0] !== "string") throw new TypeError("Invalid peer path arguments");
  const path = pathBytes.encode(args[0]);
  if (path.length > 4096) throw new TypeError("Invalid workspace path");
  const body = new Uint8Array(path.length + 2);
  body[0] = code;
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
  if (body.length < 2 || body.length > 4098 || (code !== 3 && flags)) throw new TypeError("Invalid peer path command");
  if (code === 2 || code === 4) {
    if (body.length !== 6) throw new TypeError("Invalid peer path handle");
    const id = new DataView(body.buffer, body.byteOffset).getUint32(2, true);
    if (!id) throw new TypeError("Invalid peer path handle");
    return { op: code === 2 ? "fileGetattr" : "closeFile", args: [String(id)] };
  }
  const path = paths.decode(body.subarray(2));
  if (code === 1 || code === 5) return { op: code === 1 ? "getattr" : "readdir", args: [path] };
  if (code !== 3 || flags > 15) throw new TypeError("Invalid peer path command");
  return { op: "open", args: [path, { read: !!(flags & 1), write: !!(flags & 2), truncate: !!(flags & 4), append: !!(flags & 8) }] };
}

const pathAttributeDecimals = ["size", "nlink", "atimeMs", "mtimeMs", "ctimeMs"] as const;

// Native and JavaScript decimal printers can spell the same binary64 value differently.
// The strict JSON decoder checks the spelling of number tokens, so these fields carry text.
export function encodePeerPathAttributes(attributes: Record<string, unknown>) {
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

const maxUint64 = (1n << 64n) - 1n;
const maxOffset = (1n << 63n) - 1n;

function operation(value: number): value is PeerOperation {
  return (value >= peerOperation.read && value <= peerOperation.write) ||
    (value >= peerOperation.mount && value <= peerOperation.artifactClose);
}

function validate(header: PeerHeader) {
  if (header.sequence < 1n || header.sequence > maxUint64 || header.request < 1n || header.request > maxUint64 ||
      header.offset < 0n || header.offset > maxOffset ||
      [header.serviceNs, header.readNs, header.verifyNs].some(value => value < 0n || value > maxUint64) ||
      [header.stream, header.handle, header.error].some(value => !Number.isInteger(value) || value < 0 || value > 0xffffffff) ||
      [header.length, header.requested].some(value => !Number.isInteger(value) || value < 0 || value > peerBulkBytes) ||
      !operation(header.operation) || (header.direction !== 0 && header.direction !== 1) ||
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
  if (bytes.byteLength > peerSmallBytes) return fail("$", "invalid-value", "Peer artifact request exceeds its size limit.");
  let text: string;
  try { text = paths.decode(bytes); }
  catch { return fail("$", "invalid-value", "Peer artifact request must be UTF-8."); }
  const decoded = decodeJsonText(text);
  if (!decoded.ok) return decoded;
  const record = recordAt(decoded.value, "$");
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
