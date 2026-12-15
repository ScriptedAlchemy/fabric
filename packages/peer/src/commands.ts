import { setImmediate } from "node:timers/promises";
import { decodePeerFilesystemPage, peerBulkBytes, peerOperation, peerPathCanPage, peerSmallBytes } from "@fabric/contract/peer";
import { field } from "@fabric/contract/wire";
import { PeerDispatchError } from "./frames.ts";
import type { PeerCommandHeader, PeerFrames, PeerReply } from "./frames.ts";
import type { NativePeerCommand, PeerCommandOperation, PeerEngine } from "./native.ts";

const empty = Buffer.alloc(0);

async function withCredit<T>(call: () => T, signal: AbortSignal): Promise<T> {
  for (;;) {
    signal.throwIfAborted();
    try { return call(); }
    catch (error) { if (field(error, "errno") !== 11) throw error; }
    await setImmediate(undefined, { signal });
  }
}

/** Stops waiting for `work` when `signal` aborts, without cancelling the work itself. */
export async function cancellable<T>(work: Promise<T>, signal: AbortSignal) {
  if (signal.aborted) {
    work.catch(() => {});
    throw signal.reason;
  }
  const stopped = Promise.withResolvers<never>();
  const abort = () => stopped.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try { return await Promise.race([work, stopped.promise]); }
  finally { signal.removeEventListener("abort", abort); }
}

export function peerCommands(frames: PeerFrames, native: PeerEngine | undefined,
  handle: (frame: PeerCommandHeader, body: Buffer, signal: AbortSignal) => Promise<PeerReply>) {
  const active = new Map<number, AbortController>();
  if (native) {
    const callback: NativePeerCommand = (id, slot, operation, stream, handleId, body) => {
      const dispatch = async (): Promise<PeerReply> => {
        if (operation !== peerOperation.application) {
          return handle({ stream, operation, handle: handleId, offset: 0n, requested: peerSmallBytes }, body, frames.signal);
        }
        if (handleId === 1) {
          active.get(stream)?.abort(new Error("Peer cancelled the application request"));
          return {};
        }
        if (active.has(stream)) throw new Error("Duplicate active application stream");
        const request = new AbortController();
        active.set(stream, request);
        try {
          return await handle({ stream, operation, handle: 0, offset: 0n, requested: peerSmallBytes },
            body, AbortSignal.any([frames.signal, request.signal]));
        } finally {
          active.delete(stream);
        }
      };
      void dispatch().then(async reply => {
        const bytes = reply.body ? Buffer.from(reply.body.buffer, reply.body.byteOffset, reply.body.byteLength) : empty;
        await withCredit(() => native.replyCommand(id, slot, bytes, reply.error ?? 0), frames.signal);
      }).catch(error => frames.close(error));
    };
    native.onCommand(callback);
  }

  async function postNative(operation: PeerCommandOperation, stream: number, body: Buffer, signal: AbortSignal, handle: number) {
    if (!native) throw new Error("No native peer lane");
    const output = operation === peerOperation.filesystemPageRelease ? empty : Buffer.allocUnsafe(peerSmallBytes);
    // A full send queue is the only case that can be retried. It has not posted a frame.
    const { reply } = await withCredit(() => ({ reply: native.command(operation, stream, handle, body, output) }), signal);
    return { reply, output };
  }

  async function command(operation: PeerCommandOperation, stream: number, body: Buffer, signal: AbortSignal, handle = 0) {
    if (!native) return frames.exchange({ operation, stream, handle, requested: peerSmallBytes, body }, signal);
    const { reply, output } = await postNative(operation, stream, body, signal, handle);
    try {
      const bytes = await cancellable(reply, signal);
      return output.subarray(0, bytes);
    } catch (error) {
      if (signal.aborted) {
        if (operation === peerOperation.application && handle === 0 && !frames.signal.aborted) {
          void command(operation, stream, empty, frames.signal, 1).catch(reason => frames.close(reason));
        }
        throw signal.reason;
      }
      throw new PeerDispatchError(error);
    }
  }

  function filesystem(stream: number, request: Buffer, signal: AbortSignal, operation: 17 | 20 = peerOperation.filesystem) {
    const paged = operation === peerOperation.filesystem || peerPathCanPage(request);
    async function collect() {
      const chunks: Uint8Array[] = [];
      let size = 0, ticket = 0;
      try {
        for (;;) {
          signal.throwIfAborted();
          const body = ticket ? empty : request;
          let bytes: Buffer;
          if (!paged) bytes = await command(operation, stream, body, signal, ticket);
          else if (native) {
            const { reply, output } = await postNative(operation, stream, body, signal, ticket);
            // The engine can still write this buffer after the caller stops waiting.
            try { bytes = output.subarray(0, await reply); }
            catch (error) { throw new PeerDispatchError(error); }
          } else {
            // Cancelling an exchange would reset the whole mount, not just this listing.
            bytes = await frames.exchange({ operation, stream, handle: ticket, requested: peerSmallBytes, body }, frames.signal);
          }
          const page = decodePeerFilesystemPage(bytes);
          ticket = page.ticket;
          signal.throwIfAborted();
          chunks.push(page.body);
          size += page.body.byteLength;
          if (size > peerBulkBytes) throw new Error("Peer filesystem reply exceeds its size limit");
          if (!ticket) return chunks.length === 1
            ? Buffer.from(page.body.buffer, page.body.byteOffset, page.body.byteLength) : Buffer.concat(chunks, size);
        }
      } finally {
        if (ticket && !frames.signal.aborted) {
          const release = peerOperation.filesystemPageRelease;
          if (native && operation === peerOperation.path) {
            const { reply } = await postNative(release, stream, empty, frames.signal, ticket);
            await reply;
          } else {
            await frames.exchange({ operation: release, stream, handle: ticket }, frames.signal);
          }
        }
      }
    }
    const work = collect();
    return paged ? cancellable(work, signal) : work;
  }
  return { command, filesystem };
}
