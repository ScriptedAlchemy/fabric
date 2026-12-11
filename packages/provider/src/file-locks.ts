import { Buffer } from "node:buffer";
import { encodePeerPath } from "@fabric/contract/peer";
import type { PeerLockRequest } from "@fabric/contract/peer";
import type { NativeFileLocks } from "@fabric/peer/native";

interface FileLockRange {
  start: number;
  length: number;
  procId: number;
  owner: string;
}

interface FileLockRequest extends FileLockRange {
  handle: string;
  type: 0 | 1 | 2;
}

interface LockRecord {
  handle: string;
  start: number;
  end: number;
  type: 0 | 1;
  owner: string;
  procId: number;
}

function endOf({ start, length }: FileLockRange): number {
  return length === 0 ? Infinity : start + length - 1;
}

function sameOwner(record: LockRecord, request: FileLockRange): boolean {
  return record.owner === request.owner && record.procId === request.procId;
}

function overlaps(record: LockRecord, start: number, end: number): boolean {
  return record.start <= end && start <= record.end;
}

class ExportFileLocks {
  readonly #files = new Map<string, LockRecord[]>();

  lock(file: string, request: FileLockRequest) {
    const end = endOf(request);
    const records = this.#files.get(file) ?? [];
    if (request.type !== 2 && records.some(record => !sameOwner(record, request) &&
      overlaps(record, request.start, end) && (record.type === 1 || request.type === 1))) return { status: 1 as const };

    const next: LockRecord[] = [];
    for (const record of records) {
      if (!sameOwner(record, request) || !overlaps(record, request.start, end)) {
        next.push(record);
        continue;
      }
      if (record.start < request.start) next.push({ ...record, end: request.start - 1 });
      if (record.end > end) next.push({ ...record, start: end + 1 });
    }
    if (request.type !== 2) {
      next.push({ handle: request.handle, start: request.start, end, type: request.type, owner: request.owner, procId: request.procId });
    }
    this.#save(file, next);
    return { status: 0 as const };
  }

  query(file: string, request: FileLockRange & { type: 0 | 1 }) {
    const conflict = this.#files.get(file)?.find(record =>
      !sameOwner(record, request) && overlaps(record, request.start, endOf(request)) && (record.type === 1 || request.type === 1));
    if (!conflict) return { type: 2 as const, start: request.start, length: request.length, procId: request.procId, clientId: "" };
    return { type: conflict.type, start: conflict.start, length: Number.isFinite(conflict.end) ? conflict.end - conflict.start + 1 : 0,
      procId: conflict.procId, clientId: conflict.owner };
  }

  releaseFileHandle(file: string, owner: string, handle: string): void {
    const records = this.#files.get(file);
    if (records) this.#save(file, records.filter(record => record.owner !== owner || record.handle !== handle));
  }

  #save(file: string, records: LockRecord[]) {
    if (records.length === 0) this.#files.delete(file);
    else this.#files.set(file, records);
  }
}

export function createFileLocks(native?: NativeFileLocks) {
  if (!native) {
    const local = new ExportFileLocks();
    return (device: bigint | number, inode: bigint | number, owner: string, handle: string) => {
      const file = `${device}:${inode}`;
      return {
        lock: (request: PeerLockRequest) => local.lock(file, { ...request, owner, handle }),
        query: (request: Omit<PeerLockRequest, "block" | "type"> & { type: 0 | 1 }) => local.query(file, { ...request, owner }),
        close: () => local.releaseFileHandle(file, owner, handle),
      };
    };
  }

  const nativeOwners = new Map<string, { id: bigint; handles: number }>();
  let nextNativeHandle = 0;
  return (device: bigint | number, inode: bigint | number, owner: string) => {
    if (nextNativeHandle === 0xffffffff) throw new Error("Native lock handles exhausted");
    const id = ++nextNativeHandle;
    let scope = nativeOwners.get(owner);
    if (!scope) {
      scope = { id: native.newLockOwner(), handles: 0 };
      nativeOwners.set(owner, scope);
    }
    scope.handles++;
    const fileDevice = BigInt(device);
    const fileInode = BigInt(inode);
    const scopeId = scope.id;
    const apply = (op: "lockFile" | "getLock", request: object) => {
      const command = encodePeerPath(op, [String(id), request]);
      if (!command) throw new Error("Missing native lock command");
      return native.fileLock(scopeId, fileDevice, fileInode, Buffer.from(command));
    };
    return {
      lock(request: PeerLockRequest) {
        const result = apply("lockFile", request);
        if (!("status" in result)) throw new Error("Invalid native lock response");
        return result;
      },
      query(request: Omit<PeerLockRequest, "block" | "type"> & { type: 0 | 1 }) {
        const result = apply("getLock", request);
        if (!("type" in result)) throw new Error("Invalid native lock query response");
        return result;
      },
      close() {
        native.releaseFileLocks(scopeId, id);
        if (--scope.handles === 0) nativeOwners.delete(owner);
      },
    };
  };
}
