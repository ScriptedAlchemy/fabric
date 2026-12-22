import { spawn } from "node:child_process";
import { addAbortListener } from "node:events";
import type { Readable } from "node:stream";
import { mainModule } from "./build-dir.ts";
import { jobRecordReader } from "./job-record.ts";
import type { JobRecord, SettledRecord } from "./job-record.ts";

export type OutputSink = (bytes: Uint8Array) => void | Promise<void>;

export interface CommandIO {
  /** An array is written part by part, so its parts are never joined into one copy. */
  stdin?: string | Uint8Array | readonly Uint8Array[];
  onStdout?: OutputSink;
  onStderr?: OutputSink;
  onReport?: (bytes: Uint8Array) => void;
  /** Receives the job's registration and settlement as the CLI writes them on its record descriptor. */
  onRecord?: (record: JobRecord) => void;
  signal?: AbortSignal;
}

export interface CommandResult {
  /** Unset when the CLI failed before it created a job. */
  id?: string;
  /** Unset when the CLI ended without settling a job. */
  settled?: SettledRecord;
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

export const recordFd = 4;

export async function executeCli(args: readonly string[], home: string, io: CommandIO = {}): Promise<CommandResult> {
  io.signal?.throwIfAborted();
  if (args.some(arg => typeof arg !== "string")) throw new TypeError("Expected string arguments for the Fabric CLI.");
  // The child can take input long after the caller has reused its buffer.
  const input = io.stdin instanceof Uint8Array ? Buffer.from(io.stdin) : io.stdin;
  const parts = Array.isArray(input) ? input : input === undefined ? [] : [input];
  if (parts.some(part => typeof part !== "string" && !(part instanceof Uint8Array))) throw new TypeError("Expected text or bytes on stdin.");
  const stop = new AbortController();
  const signal = io.signal ? AbortSignal.any([io.signal, stop.signal]) : stop.signal;
  const child = spawn(process.execPath, [mainModule, ...args], {
    env: { ...process.env, FABRIC_HOME: home }, stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"],
  });
  const closed = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (exitCode, signal) => resolve({ exitCode, signal }));
  });
  using interrupt = addAbortListener(signal, () => { child.kill("SIGTERM"); });
  child.stdin.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EPIPE" && error.code !== "ECONNRESET") stop.abort(error);
  });
  for (const part of parts) child.stdin.write(part);
  child.stdin.end();
  let id: string | undefined;
  let settled: SettledRecord | undefined;
  const records = jobRecordReader();
  const accept = (bytes: Uint8Array) => {
    for (const record of records.push(bytes)) {
      if (record.type === "registered") id = record.id;
      else settled = record;
      io.onRecord?.(record);
    }
  };
  async function readRecords() {
    for await (const chunk of child.stdio[recordFd] as Readable) accept(chunk);
    records.end();
  }
  const streams = [
    consume(child.stdout, io.onStdout, signal),
    consume(child.stderr, io.onStderr, signal),
    consume(child.stdio[3] as Readable, io.onReport),
  ] as const;
  const recorded = readRecords();
  try {
    const [exit, out, err, details] = await Promise.all([closed, ...streams, recorded]);
    signal.throwIfAborted();
    return { ...exit, ...(id && { id }), ...(settled && { settled }), stdout: out.bytes, stderr: err.bytes, diagnostics: details.bytes.toString(),
      clipped: { stdout: out.clipped, stderr: err.clipped, diagnostics: details.clipped } };
  } catch (error) {
    stop.abort(error);
    await Promise.allSettled([closed, ...streams, recorded]);
    throw signal.reason;
  }
}

export function settledJob(result: CommandResult) {
  if (result.exitCode === 0 && !result.settled) {
    throw new Error(result.id ? `The Fabric CLI exited 0 without settling job ${result.id}.` : "The Fabric CLI exited 0 without registering a job.");
  }
  return result;
}

export function successful(result: CommandResult) {
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.toString().trim() || result.diagnostics.trim() || `Fabric exited with ${result.signal ?? result.exitCode}.`);
  }
  return result;
}
