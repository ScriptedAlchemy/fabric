/** Peer frame header. All integers on the wire are unsigned and little-endian. */
export const peerHeaderBytes = 88;
export const peerTagOffset = 72;
export const peerSmallBytes = 64 * 1024;
export const peerBulkBytes = 1024 * 1024;
const peerFilesystemPageHeaderBytes = 4;
export const peerFilesystemPageBytes = peerSmallBytes - peerFilesystemPageHeaderBytes;
export const peerFileErrors = ["EIO", "EACCES", "EROFS", "EBADF", "EINVAL", "ENOENT", "ENOSPC", "ETIMEDOUT", "ECANCELED"] as const;

export const peerOperation = { read: 1, echo: 2, close: 3, truncate: 4, write: 5,
  mount: 16, filesystem: 17, unmount: 18, reset: 19 } as const;
export type PeerOperation = (typeof peerOperation)[keyof typeof peerOperation];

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
    (value >= peerOperation.mount && value <= peerOperation.reset);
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
