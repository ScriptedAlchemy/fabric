import { setImmediate } from "node:timers/promises";
import { decodePeerFilesystemPage, peerBulkBytes, peerOperation, peerSmallBytes } from "@fabric/contract/peer";
import { field } from "@fabric/contract/wire";
import { PeerDispatchError } from "./frames.ts";
import type { PeerFrames, PeerReply } from "./frames.ts";
import type { PeerEngine, PeerFilesystemHandler } from "./native.ts";

const empty = Buffer.alloc(0);

async function withCredit<T>(call: () => T, signal: AbortSignal): Promise<T> {
  for (;;) {
    signal.throwIfAborted();
    try { return call(); }
    catch (error) { if (field(error, "errno") !== 11) throw error; }
    await setImmediate(undefined, { signal });
  }
}

async function cancellable<T>(work: Promise<T>, signal: AbortSignal) {
  const stopped = Promise.withResolvers<never>();
  const abort = () => stopped.reject(signal.reason);
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  try { return await Promise.race([work, stopped.promise]); }
  finally { signal.removeEventListener("abort", abort); }
}

/** Filesystem commands use the attached small class for this session. */
export function filesystemFrames(frames: PeerFrames, native: PeerEngine | undefined,
  handle: (stream: number, ticket: number, body: Buffer, signal: AbortSignal) => Promise<PeerReply>) {
  if (native) {
    const callback: PeerFilesystemHandler = (id, slot, stream, ticket, body) => {
      void handle(stream, ticket, body, frames.signal).then(async reply => {
        const bytes = reply.body ? Buffer.from(reply.body.buffer, reply.body.byteOffset, reply.body.byteLength) : empty;
        await withCredit(() => native.replyFilesystem(id, slot, bytes, reply.error ?? 0), frames.signal);
      }).catch(error => frames.close(error));
    };
    native.onFilesystem(callback);
  }

  async function page(operation: 17 | 20, stream: number, ticket: number, body: Buffer, signal: AbortSignal) {
    if (!native) return frames.exchange({ operation, stream, handle: ticket, requested: peerSmallBytes, body }, signal);
    const output = Buffer.allocUnsafe(peerSmallBytes);
    // A full send queue is the only case that can be retried. It has not posted a frame.
    const done = await withCredit(() => {
      const reply = native.filesystem(operation, stream, ticket, body, output);
      return { reply };
    }, signal);
    try {
      const bytes = await cancellable(done.reply, signal);
      return output.subarray(0, bytes);
    } catch (error) {
      signal.throwIfAborted();
      throw new PeerDispatchError(error);
    }
  }

  return async (stream: number, command: Buffer, signal: AbortSignal, operation: 17 | 20 = peerOperation.filesystem) => {
    const chunks: Uint8Array[] = [];
    let current = decodePeerFilesystemPage(await page(operation, stream, 0, command, signal));
    let size = 0;
    for (;;) {
      chunks.push(current.body);
      size += current.body.byteLength;
      if (size > peerBulkBytes) throw new Error("Peer filesystem reply exceeds its size limit");
      if (!current.ticket) return chunks.length === 1
        ? Buffer.from(current.body.buffer, current.body.byteOffset, current.body.byteLength) : Buffer.concat(chunks, size);
      current = decodePeerFilesystemPage(await page(operation, stream, current.ticket, empty, signal));
    }
  };
}
