import { createRequire } from "node:module";
import type { PeerOperation } from "@fabric/contract/peer";
import type { FileDescriptorBudget } from "./file-descriptors.ts";
export { fileDescriptors, fileDescriptorLimitMessage } from "./file-descriptors.ts";
export type { FileDescriptorBudget } from "./file-descriptors.ts";

export const peerTimingBytes = 11 * 8;

export type PeerCommandOperation = 17 | 20 | 21 | 26;
export type NativePeerCommand = (id: bigint, slot: number, operation: PeerCommandOperation, stream: number, handle: number, body: Buffer) => void;
export interface PeerEngineStats {
  reservedBytes: number;
  descriptors: number;
  mounts: number;
  directoryPages: number;
  busySlots: number;
  admittedOperations: number;
  lateAdmissions: number;
  expiredOperations: number;
  lastAdmissionNs: number;
  lastAdmissionDeadlineNs: number;
  firstRefusalNs: number;
  firstRefusalDeadlineNs: number;
  /** 1 while the JavaScript thread watches the small lane's completions itself. */
  watching: number;
  directWakes: number;
  /** 1 while the JavaScript loop is kept from sleeping because a reply or the next command is expected soon. */
  hot: number;
  /** Moving average of the gap between commands this side handled. The loop stays awake when it is under 5 ms. */
  commandGapNs: number;
  /** Owned read completions from the Linux peer-link addon. */
  ownedReads?: number;
  /** Moving average of the time this side's replies took. A pending call keeps the loop awake for 1.25 times it. */
  replyTimeNs: number;
}

export interface PeerEngine {
  readonly port?: number;
  readonly ready: Promise<unknown>;
  readonly closed: Promise<unknown>;
  invoke(op: PeerOperation, stream: number, handle: number, offset: bigint, bytes: number, spin: number,
    buffer: Buffer, timings: Buffer): number | Promise<number>;
  invoke(op: 1 | 2, stream: number, handle: number, offset: bigint, bytes: number, spin: number,
    buffer: undefined, timings: Buffer): Buffer<ArrayBuffer> | Promise<Buffer<ArrayBuffer>>;
  command(operation: PeerCommandOperation, stream: number, ticket: number, body: Buffer, output: Buffer): Promise<number>;
  onCommand(handler: NativePeerCommand): void;
  replyCommand(id: bigint, slot: number, body: Buffer, error: number): void;
  register(handle: number, stream: number, fd: number, writable: boolean, deadline: bigint, gate: boolean, reserved?: true): number;
  /** Past the deadline the engine admits nothing and holds the mount's requests for up to `lapseNs`, until a renewal. */
  bindMount(stream: number, root: number, path: string, writable: boolean, deadline: bigint, owners: bigint, lapseNs: bigint): void;
  /** Renews a mount that has not ended. A deadline of 0 ends it at once. */
  renewMount(stream: number, deadline: bigint): void;
  retireMount(stream: number): Promise<void>;
  renew(handle: number, deadline: bigint): boolean;
  metadata(stream: number, handle: number, acquire: true): { fd: number; writable: boolean };
  metadata(stream: number, handle: number, acquire: false): void;
  retire(stream: number, handle: number): Promise<void>;
  stats(): PeerEngineStats;
  stop(): void;
}

export interface NativeFileLocks {
  readonly fileDescriptors?: FileDescriptorBudget;
  newLockOwner(): bigint;
  fileLock(owner: bigint, device: bigint, inode: bigint, writable: boolean, command: Uint8Array):
    { status: 0 | 1 } | { type: 0 | 1 | 2; start: number; length: number; procId: number; clientId: string };
  releaseFileLocks(owner: bigint, handle: number): void;
  /** A table of the guest owners an export's files show. bindMount takes it, or 0n for an export without one. */
  newFileOwners(): bigint;
  setDefaultFileOwner(table: bigint, uid: number, gid: number): void;
  /** `birth` is the inode's creation time in nanoseconds, or 0n. The record does not apply to a file born later. */
  setFileOwner(table: bigint, device: bigint, inode: bigint, birth: bigint, uid: number, gid: number): void;
  removeFileOwner(table: bigint, device: bigint, inode: bigint): void;
  /** Until the creation ends, lookups wait before they answer for a file without a record that was born at `since` or later. */
  beginFileCreation(table: bigint, since: bigint): bigint;
  endFileCreation(table: bigint, creation: bigint): void;
  releaseFileOwners(table: bigint): void;
}

export interface NativePeer extends NativeFileLocks {
  readonly fileDescriptors: FileDescriptorBudget;
  /** Bytes one engine registers for its lanes. */
  readonly laneBytes: number;
  /** `admittedBytes` is what lane admission reserved; the engine refuses to register more with ENOMEM. */
  start(local: string, remote: string, port: number, key: Buffer, admittedBytes: number): PeerEngine;
}

/** The caller supplies the path after verifying the artifact's manifest digest. */
export function loadPeerEngine(path: string): NativePeer {
  return createRequire(path)(path);
}
