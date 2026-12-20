import type { Writable } from "node:stream";

const gone = new WeakSet<Writable>();

function brokenPipe(stream: Writable, error: unknown) {
  if (!(error instanceof Error) || !("code" in error)) return false;
  // macOS can report ENOTCONN when a reader closes a child process's stdio pipe mid-write.
  return error.code === "EPIPE" || (error.code === "ENOTCONN" && (stream === process.stdout || stream === process.stderr));
}

/** Whether the process reading this stream has exited, as `head` does in `fabric doctor | head -1`. */
export function readerClosed(stream: Writable) {
  return gone.has(stream);
}

/** Drop later writes to stdout or stderr once their reader has exited. */
export function quietBrokenPipes() {
  for (const stream of [process.stdout, process.stderr]) {
    stream.on("error", error => {
      // After a broken pipe the stream is destroyed, and each later write reports that instead.
      if (brokenPipe(stream, error) || gone.has(stream)) gone.add(stream);
      // Without another listener, any other error stays fatal as it is by default.
      else if (stream.listenerCount("error") === 1) throw error;
    });
  }
}

/** Keep a job's output credit until the destination can accept another chunk. A destination whose reader exited takes nothing. */
export async function writeOutput(stream: Writable, chunk: Uint8Array, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  if (gone.has(stream)) return;
  return new Promise<void>((resolve, reject) => {
    const closed = () => finish(gone.has(stream) ? undefined : new Error("The output stream closed before it drained"));
    const aborted = () => finish(signal.reason);
    const drained = () => finish();
    const failed = (error: Error) => {
      if (!brokenPipe(stream, error)) return finish(error);
      gone.add(stream);
      finish();
    };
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
    catch (error) { failed(error instanceof Error ? error : new Error(String(error))); }
  });
}
