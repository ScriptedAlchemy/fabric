import type { Writable } from "node:stream";

/** Keep a job's output credit until the destination can accept another chunk. */
export async function writeOutput(stream: Writable, chunk: Uint8Array, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const closed = () => finish(new Error("The output stream closed before it drained"));
    const aborted = () => finish(signal.reason);
    const drained = () => finish();
    const failed = (error: Error) => finish(error);
    function finish(error?: unknown) {
      stream.removeListener("drain", drained);
      stream.removeListener("error", failed);
      stream.removeListener("close", closed);
      signal.removeEventListener("abort", aborted);
      if (error !== undefined) reject(error);
      else resolve();
    }
    stream.once("drain", drained);
    stream.once("error", failed);
    stream.once("close", closed);
    signal.addEventListener("abort", aborted, { once: true });
    if (stream.destroyed || stream.writableEnded) { closed(); return; }
    try { if (stream.write(chunk)) finish(); }
    catch (error) { finish(error); }
  });
}
