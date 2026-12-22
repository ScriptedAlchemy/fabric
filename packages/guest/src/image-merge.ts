import type { FileHandle } from "node:fs/promises";
import { Worker } from "node:worker_threads";
import type { GuestRoot } from "@fabric/contract";
import { abortable } from "./abort.ts";
import type { FlatImage, ImageLayerFile, imageLimits } from "./image-layers.ts";
import type { MergeReply } from "./image-merge-worker.ts";
import { RootArchiveError } from "./root-image.ts";

export interface MergeRequest {
  readonly layers: readonly ImageLayerFile[];
  readonly workingDir?: string | undefined;
  readonly maxBytes: number;
  readonly limits?: typeof imageLimits;
}

export interface MergeOptions extends MergeRequest {
  readonly signal: AbortSignal;
  /** What the file tree may take in memory. An image within `imageLimits` needs less. */
  readonly memoryMiB?: number;
  /** The time for the whole merge, for a job whose own deadline is later or missing. */
  readonly timeoutMs?: number;
}

export interface MergedImage extends Pick<FlatImage, "archiveBytes" | "imageBytes">, AsyncDisposable {
  /** Writes the archive and closes the file. */
  write(output: FileHandle): Promise<GuestRoot>;
}

/**
 * `flattenLayers` in a thread of its own, so a large image keeps no other job of the provider waiting, and one that
 * takes too much memory or time fails alone. The thread is gone when this rejects and when the result is disposed.
 */
export async function mergeLayers({ signal, memoryMiB = 2048, timeoutMs = 15 * 60_000, ...request }: MergeOptions): Promise<MergedImage> {
  signal.throwIfAborted();
  // Resolved by name, because the CLI is one file that holds this module but not the thread's.
  const worker = new Worker(new URL(import.meta.resolve("@fabric/guest/image-merge-worker")),
    { workerData: request, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: memoryMiB } });
  const ended = new AbortController();
  worker.on("error", (error: NodeJS.ErrnoException) => ended.abort(error.code === "ERR_WORKER_OUT_OF_MEMORY"
    ? new RootArchiveError(`The image needs more than ${memoryMiB} MiB of memory to unpack.`) : error));
  worker.on("exit", () => {
    // A worker can post its last reply and exit before the parent handles the message. Let the message arrive first.
    setImmediate(() => ended.abort(new Error("The thread that merges an image's layers ended early")));
  });
  const timer = setTimeout(() => ended.abort(new RootArchiveError(`The image took more than ${timeoutMs / 1000} seconds to unpack.`)), timeoutMs);
  const either = AbortSignal.any([signal, ended.signal]);
  async function stop() {
    clearTimeout(timer);
    await worker.terminate();
  }
  async function next() {
    try {
      const reply = await abortable(() => new Promise<MergeReply>(resolve => worker.once("message", resolve)), either);
      if ("refused" in reply) throw new RootArchiveError(reply.refused);
      return reply;
    } catch (error) {
      await stop();
      throw error;
    }
  }
  const first = await next();
  if (!("flat" in first)) throw new Error("The merge replied out of turn");
  return {
    ...first.flat,
    async write(output) {
      worker.postMessage(output, [output]);
      const done = await next();
      if (!("root" in done)) throw new Error("The merge replied out of turn");
      return done.root;
    },
    [Symbol.asyncDispose]: stop,
  };
}
