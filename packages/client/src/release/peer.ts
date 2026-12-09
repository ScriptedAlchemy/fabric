import { setImmediate } from "node:timers/promises";
import { MAX_JSON_BYTES, parseSha256 } from "@fabric/contract";
import type { ProviderAddress } from "@fabric/contract/membership";
import { decodePeerArtifact, peerBulkBytes, peerOperation } from "@fabric/contract/peer";
import { field } from "@fabric/contract/wire";
import type { PeerSessions } from "@fabric/peer";
import { peerTimingBytes } from "@fabric/peer/native";
import { untilAbort } from "../abort.ts";
import type { ReleaseFileSource } from "./cache.ts";
import { ReleaseRefused } from "./refusal.ts";

export function peerRelease(sessions: PeerSessions, target: ProviderAddress, digest: string): ReleaseFileSource {
  const parsed = parseSha256(digest);
  if (!parsed.ok) throw new TypeError(parsed.error.message);
  const release = parsed.value;

  return {
    digest: release,
    async read(path, expected, outer) {
      const timeout = AbortSignal.timeout(30_000);
      const signal = outer ? AbortSignal.any([outer, timeout]) : timeout;
      const session = await sessions.connect(target, signal);
      const stream = session.frames.newStream();
      const end = session.frames.retain();
      const native = session.native;
      const timings = Buffer.alloc(peerTimingBytes);
      let opened = false;
      try {
        const reply = await session.frames.exchange({ operation: peerOperation.artifactOpen, stream,
          body: Buffer.from(JSON.stringify({ release, path })) }, signal);
        opened = true;
        const artifact = decodePeerArtifact(reply);
        if (expected === undefined ? artifact.bytes > MAX_JSON_BYTES : expected !== artifact.bytes) {
          throw new ReleaseRefused("digest-mismatch", { path, message: "Peer reported an unexpected release file size" });
        }
        const chunks: Buffer[] = [];
        for (let offset = 0; offset < artifact.bytes; offset += peerBulkBytes) {
          signal.throwIfAborted();
          const at = BigInt(offset);
          let chunk: Buffer;
          if (native) {
            for (;;) {
              signal.throwIfAborted();
              let transfer: Buffer | Promise<Buffer>;
              try { transfer = native.invoke(peerOperation.read, stream, artifact.handle, at, peerBulkBytes, 0, undefined, timings); }
              catch (error) {
                if (field(error, "errno") !== 11) throw error;
                await setImmediate(undefined, { signal });
                continue;
              }
              chunk = await untilAbort(() => transfer, signal);
              break;
            }
          } else {
            chunk = await session.frames.exchange({ operation: peerOperation.read, stream,
              handle: artifact.handle, offset: at, requested: peerBulkBytes }, signal);
          }
          if (chunk.length !== Math.min(peerBulkBytes, artifact.bytes - offset)) {
            throw new ReleaseRefused("digest-mismatch", { path, message: "Peer returned an unexpected release chunk size" });
          }
          chunks.push(chunk);
        }
        return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, artifact.bytes);
      } finally {
        try {
          if (opened && !session.frames.signal.aborted) {
            await session.frames.exchange({ operation: peerOperation.artifactClose, stream }, AbortSignal.timeout(5_000))
              .catch(error => session.frames.close(error));
          }
        } finally { end(); }
      }
    },
  };
}
