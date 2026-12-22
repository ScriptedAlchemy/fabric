import { setImmediate } from "node:timers/promises";
import { getSystemErrorName } from "node:util";
import { filesystemChunkBytes, parseMountGrant } from "@fabric/contract";
import type { JobTransfer, MountGrant } from "@fabric/contract";
import type { ProviderAddress } from "@fabric/contract/membership";
import { decodePeerOpened, decodePeerPathAttributes, decodePeerWalk, encodePeerPath, mountPathCacheMs, mountRecalls, parsePeerFilesystemReply, peerFileErrors, peerOperation } from "@fabric/contract/peer";
import { field, isRecord } from "@fabric/contract/wire";
import type { PeerSessions } from "@fabric/peer";
import { fileAttributesVersion } from "@fabric/peer";
import { PeerReplyError } from "@fabric/peer/frames";
import { peerTimingBytes } from "@fabric/peer/native";
import { untilAbort } from "./abort.ts";
import { createPathCache, OwnerRefusal } from "./path-cache.ts";
import { filesystemFromOperations } from "./filesystem-client.ts";
import type { FilesystemPayloadAccumulator } from "./filesystem-client.ts";

const mountTeardownMs = 30_000;

function fault(code: string, message: string, cause?: unknown) {
  return Object.assign(new Error(message, { cause }), { code });
}

function handleId(value: unknown) {
  if (typeof value !== "string" || !/^[1-9][0-9]{0,9}$/.test(value) || Number(value) > 0xffffffff) {
    throw fault("EBADF", "Invalid peer file handle");
  }
  return Number(value);
}

function fileOffset(value: unknown, length: number) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > Number.MAX_SAFE_INTEGER - length) {
    throw fault("EINVAL", "Invalid peer file offset");
  }
  return BigInt(value);
}

export async function openPeerMount(sessions: PeerSessions, target: ProviderAddress, value: unknown,
  expected: Pick<MountGrant, "export" | "job" | "mode" | "snapshot">, signal: AbortSignal,
  payloads?: FilesystemPayloadAccumulator) {
  const parsed = parseMountGrant(value);
  if (!parsed.ok) throw fault("EINVAL", parsed.error.message);
  const grant = parsed.value;
  if (grant.exporter !== target.id || grant.job !== expected.job || grant.export !== expected.export || grant.mode !== expected.mode ||
      grant.snapshot !== expected.snapshot || !grant.url.startsWith("https://")) throw fault("EACCES", "Invalid approved mount grant");
  const session = await sessions.connect(target, signal);
  const stream = session.frames.newStream();
  const timeout = () => AbortSignal.timeout(30_000);
  function result(bytes: Buffer) {
    const decoded = parsePeerFilesystemReply(bytes);
    if (!decoded.ok) throw fault("EPROTO", "Invalid peer mount reply");
    const document = decoded.value;
    if (document.error !== undefined) {
      const code = field(document.error, "code");
      const message = field(document.error, "message");
      throw new OwnerRefusal(typeof code === "string" ? code : "EIO", typeof message === "string" ? message : "Peer mount failed");
    }
    return document.result;
  }
  const endStream = session.frames.retain();
  let recalls = false;
  try {
    const bound = await session.frames.exchange({ operation: peerOperation.mount, stream,
      requested: session.native ? 0 : mountPathCacheMs, body: Buffer.from(JSON.stringify(grant)) },
      AbortSignal.any([signal, timeout()]));
    const acknowledged = result(bound);
    recalls = acknowledged === mountRecalls;
    if (!recalls && acknowledged !== null) throw fault("EPROTO", "Invalid mount acknowledgement");
  } catch (error) {
    endStream();
    throw error;
  }

  let closed: Promise<void> | undefined;
  let closing = false;
  let dispatched = false;
  const native = session.native;
  const pending = new Set<Promise<unknown>>();
  const sample = Buffer.alloc(peerTimingBytes);

  async function runNative<T>(invoke: () => T | Promise<T>, deadline: AbortSignal): Promise<T> {
    let call: T | Promise<T>;
    for (;;) {
      deadline.throwIfAborted();
      if (closing) throw fault("EBADF", "Peer mount is closed");
      try {
        call = invoke();
        break;
      } catch (error) {
        if (field(error, "errno") !== 11) throw error;
        await setImmediate(undefined, { signal: deadline });
      }
    }
    if (!(call instanceof Promise)) return call;
    const tracked = call.finally(() => pending.delete(tracked));
    pending.add(tracked);
    // Observe even a late failure if the caller has already stopped waiting.
    void tracked.catch(() => {});
    return untilAbort(() => tracked, deadline);
  }

  // A native lane answers in microseconds, and its replies can pass a recall, which travels on TLS.
  const paths = recalls ? createPathCache((op, args) => operate(op, args)) : undefined;
  if (paths) session.pathRecalls.set(stream, paths.recall);

  async function operate(op: string, args: readonly unknown[], transfer?: "read" | Uint8Array): Promise<unknown> {
    if (closing) {
      if (op === "closeFile") return null;
      throw fault("EBADF", "Peer mount is closed");
    }
    const deadline = op === "closeFile" ? timeout() : AbortSignal.any([timeout(), signal]);
    try {
      if (op === "read" || op === "write") {
        const read = op === "read";
        const length = read ? Number(args[2]) : transfer instanceof Uint8Array ? transfer.length : 0;
        const operation = read ? peerOperation.read : peerOperation.write;
        const handle = handleId(args[0]);
        const offset = fileOffset(args[1], length);
        // The owned slab is bulk-sized but exposes only the bytes actually read. Every real 9P payload, including
        // the 1 MiB message cap minus its header, can therefore use retained ownership without an extra copy.
        if (native && read && length > 0 && length <= filesystemChunkBytes) {
          dispatched = true;
          return await runNative(() => native.invoke(peerOperation.read, stream, handle, offset, length, 25, undefined, sample), deadline);
        }
        const data = read ? Buffer.allocUnsafe(length) : transfer instanceof Uint8Array
          ? Buffer.from(transfer.buffer, transfer.byteOffset, transfer.byteLength) : Buffer.alloc(0);
        if (native) {
          dispatched = true;
          const count = await runNative(() => native.invoke(operation, stream, handle, offset, length, 25, data, sample), deadline);
          // The native writer completes the whole request or fails; its reply frame carries no write count.
          return read ? data.subarray(0, count) : length;
        }
        const bytes = await session.frames.exchange({ operation, stream, handle, offset, requested: length, ...(!read && { body: data }) }, deadline);
        dispatched = true;
        return read ? bytes : Number(result(bytes));
      }
      let path: Uint8Array | undefined;
      try { path = encodePeerPath(op, args); }
      catch (error) { throw fault("EINVAL", error instanceof Error ? error.message : "Invalid peer path operation", error); }
      const command = path ? Buffer.from(path.buffer, path.byteOffset, path.byteLength) : Buffer.from(JSON.stringify({ op, args }));
      const bytes = await session.filesystem(stream, command, deadline, path ? peerOperation.path : peerOperation.filesystem);
      dispatched = true;
      const value = result(bytes);
      const versioned = (attributes: Record<string, unknown>) => ({ ...attributes, version: fileAttributesVersion(attributes) });
      try {
        if ((op === "getattr" || op === "fileGetattr") && isRecord(value)) return versioned(decodePeerPathAttributes(value));
        if (op === "open") {
          const opened = decodePeerOpened(value);
          return { ...opened, attr: versioned(opened.attr) };
        }
        if (op === "walk") return decodePeerWalk(value, Array.isArray(args[1]) ? args[1].length : 0).map(versioned);
      } catch (error) { throw fault("EPROTO", "Invalid peer path result", error); }
      return value;
    } catch (error) {
      if (signal.aborted && op !== "closeFile") throw fault("ECANCELED", "Mount operation cancelled", signal.reason);
      if (error instanceof PeerReplyError) throw fault(peerFileErrors[error.errno - 1] ?? "EIO", error.message);
      const errno = field(error, "errno");
      if (typeof errno === "number" && errno > 0) throw fault(getSystemErrorName(-errno), String(field(error, "message")), error);
      throw error;
    }
  }

  const fs = filesystemFromOperations((op, args, transfer) =>
    // A dropped session can no longer be recalled, so what it remembers is not used again.
    paths && transfer === undefined && !closing && !signal.aborted && !session.frames.signal.aborted
      ? paths.run(op, args) : operate(op, args, transfer),
  signal, payloads ? { payloads } : {});

  function close() {
    return closed ??= (async () => {
      signal.removeEventListener("abort", abort);
      closing = true;
      const deadline = new AbortController();
      const timer = setTimeout(() => deadline.abort(new Error("Peer mount cleanup deadline reached")), mountTeardownMs);
      try {
        await untilAbort(async () => {
          try {
            if (!session.frames.signal.aborted) {
              await session.frames.exchange({ operation: peerOperation.unmount, stream }, deadline.signal);
            }
          } finally {
            await Promise.allSettled(pending);
            if (session.frames.signal.aborted) await native?.closed;
          }
        }, deadline.signal);
      } catch (error) {
        if (!deadline.signal.aborted) throw error;
      } finally {
        // The engine still owns buffers and descriptors for unfinished operations.
        clearTimeout(timer);
        if (paths) session.pathRecalls.delete(stream);
        endStream();
      }
    })();
  }

  const abort = () => { void close().catch(() => {}); };
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });

  return {
    ...fs,
    transfer(at: `/${string}`): JobTransfer | undefined {
      return dispatched ? { kind: "mount", at, protocol: native ? "rdma" : "tls", links: [session.link] } : undefined;
    },
    close,
  };
}
