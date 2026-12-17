import { spawn } from "node:child_process";
import { addAbortListener } from "node:events";
import type { Readable } from "node:stream";
import { mainModule } from "./build-dir.ts";

export type OutputSink = (bytes: Uint8Array) => void | Promise<void>;

export interface CommandIO {
  stdin?: string | Uint8Array;
  onStdout?: OutputSink;
  onStderr?: OutputSink;
  onReport?: (bytes: Uint8Array) => void;
  signal?: AbortSignal;
}

export interface CommandResult {
  /** Unset when the CLI failed before it created a job. */
  id?: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: Buffer;
  stderr: Buffer;
  diagnostics: string;
  clipped: { stdout: boolean; stderr: boolean; diagnostics: boolean };
}

const limit = 1 << 20;

async function consume(stream: Readable, sink: OutputSink | undefined, signal?: AbortSignal) {
  let size = 0, clipped = false;
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    signal?.throwIfAborted();
    const bytes = Buffer.from(chunk);
    const used = Math.min(bytes.length, limit - size);
    if (used) chunks.push(Buffer.from(bytes.subarray(0, used)));
    size += used;
    if (used < bytes.length) clipped = true;
    if (sink && !signal) await sink(bytes);
    else if (sink && signal) {
      const stopped = Promise.withResolvers<never>();
      using listener = addAbortListener(signal, () => stopped.reject(signal.reason));
      await Promise.race([Promise.resolve().then(() => sink(bytes)), stopped.promise]);
    }
  }
  return { bytes: Buffer.concat(chunks, size), clipped };
}

export async function executeCli(args: readonly string[], home: string, io: CommandIO = {}, onId?: (id: string) => void): Promise<CommandResult> {
  io.signal?.throwIfAborted();
  if (args.some(arg => typeof arg !== "string")) throw new TypeError("Expected string arguments for the Fabric CLI.");
  // The child can take input long after the caller has reused its buffer.
  const input = io.stdin instanceof Uint8Array ? Buffer.from(io.stdin) : io.stdin;
  if (input !== undefined && typeof input !== "string" && !Buffer.isBuffer(input)) throw new TypeError("Expected text or bytes on stdin.");
  const stop = new AbortController();
  const signal = io.signal ? AbortSignal.any([io.signal, stop.signal]) : stop.signal;
  const child = spawn(process.execPath, [mainModule, ...args], {
    env: { ...process.env, FABRIC_HOME: home }, stdio: ["pipe", "pipe", "pipe", "pipe"],
  });
  const closed = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (exitCode, signal) => resolve({ exitCode, signal }));
  });
  using interrupt = addAbortListener(signal, () => { child.kill("SIGTERM"); });
  child.stdin.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EPIPE" && error.code !== "ECONNRESET") stop.abort(error);
  });
  child.stdin.end(input);
  let firstLine = "";
  let id: string | undefined;
  const identify = (bytes: Uint8Array) => {
    if (!id && firstLine.length < 256) {
      firstLine += Buffer.from(bytes.subarray(0, 256 - firstLine.length)).toString("utf8");
      id = /^fabric: job ([0-9a-f-]{36}) /.exec(firstLine)?.[1];
      if (id) onId?.(id);
    }
    io.onReport?.(bytes);
  };
  const reports = child.stdio[3] as Readable;
  const streams = [
    consume(child.stdout, io.onStdout, signal),
    consume(child.stderr, io.onStderr, signal),
    // Drain job IDs through child exit even when a caller cancels its output sinks.
    consume(reports, identify),
  ] as const;
  try {
    const [exit, out, err, details] = await Promise.all([closed, ...streams]);
    signal.throwIfAborted();
    return { ...exit, ...(id && { id }), stdout: out.bytes, stderr: err.bytes, diagnostics: details.bytes.toString(),
      clipped: { stdout: out.clipped, stderr: err.clipped, diagnostics: details.clipped } };
  } catch (error) {
    stop.abort(error);
    await Promise.allSettled([closed, ...streams]);
    throw signal.reason;
  }
}

export function successful(result: CommandResult) {
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.toString().trim() || result.diagnostics.trim() || `Fabric exited with ${result.signal ?? result.exitCode}.`);
  }
  return result;
}
