import { Buffer } from "node:buffer";
import { filesystemChunkBytes } from "./filesystem.ts";
import { parseExportName } from "./identifiers.ts";
import { decodeJsonText } from "./validation.ts";
import { isRecord } from "./wire.ts";

export const legacyRdmaFrameBytes = 256 * 1024;
export const rdmaFrameBytes = filesystemChunkBytes + 4096;
export const rdmaFrameHeader = "fabric-rdma-frame-bytes";

export function rdmaFilesystemFrame(metadata: unknown, body: Uint8Array) {
  const header = Buffer.from(JSON.stringify(metadata));
  const length = 4 + header.length + body.length;
  if (length > rdmaFrameBytes) throw new RangeError("Filesystem frame exceeds the RoCEv2 size limit");
  const frame = Buffer.allocUnsafe(length);
  frame.writeUInt32BE(header.length);
  frame.set(header, 4);
  frame.set(body, 4 + header.length);
  return frame;
}

function parse(frame: Buffer) {
  if (frame.length < 4 || frame.length > rdmaFrameBytes) throw new Error("Invalid RoCEv2 filesystem frame size");
  const end = 4 + frame.readUInt32BE();
  if (end > frame.length) throw new Error("Truncated RoCEv2 filesystem header");
  const meta = decodeJsonText(frame.toString("utf8", 4, end));
  if (!meta.ok || !isRecord(meta.value)) throw new Error("Invalid RoCEv2 filesystem header");
  return { meta: meta.value, body: frame.subarray(end) };
}

export function parseRdmaFilesystemRequest(frame: Buffer) {
  const { meta, body } = parse(frame);
  const name = parseExportName(meta.export);
  const { scope, binaryRead, writeArgs } = meta;
  if (!name.ok || typeof scope !== "string" || !/^[a-f0-9]{64}$/.test(scope) ||
      typeof binaryRead !== "boolean" || writeArgs !== undefined && (typeof writeArgs !== "string" || binaryRead)) {
    throw new Error("Invalid RoCEv2 filesystem request");
  }
  return { name: name.value, scope, binaryRead, writeArgs, body };
}

export function parseRdmaFilesystemResponse(frame: Buffer) {
  const { meta, body } = parse(frame);
  const { status, binary } = meta;
  if (typeof status !== "number" || status !== 200 && (!Number.isInteger(status) || status < 400 || status > 599) ||
      typeof binary !== "boolean" || binary && status !== 200) throw new Error("Invalid RoCEv2 filesystem response");
  return { status, binary, body };
}
