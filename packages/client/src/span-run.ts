import { captureOutput } from "@fabric/contract";
import type { Span, SpanProcessRecord } from "./span.ts";

export interface SpanRunOptions {
  /**
   * Bytes for the command's stdin. Without it the command reads from `/dev/null`. An async source that has not finished
   * gets return() when the command ends, is aborted or loses its span, even while it waits in next().
   */
  stdin?: string | Uint8Array | AsyncIterable<Uint8Array>;
  /** Variables set over the member's environment for this command. */
  env?: Record<string, string>;
  /** An absolute directory. The member's own directory when absent. */
  cwd?: string;
  /**
   * Called with each chunk of stdout. The command's writes wait while the returned promise is pending, as on a full
   * pipe, and run waits for it. An abort does not wait, and the callback gets nothing after it. close does not wait
   * for it. A callback that throws kills the command, and run rejects with its error. With a callback the stream is
   * not collected.
   */
  onStdout?: (chunk: Uint8Array) => void | Promise<void>;
  onStderr?: (chunk: Uint8Array) => void | Promise<void>;
  /** Runs beside the span's other commands instead of after them. */
  background?: boolean;
  /** Kills the command, the processes it placed on other members and the stubs that stand for them. */
  signal?: AbortSignal;
}

export interface SpanCommandResult {
  exitCode: number | null;
  signal: number | null;
  /** Set when the span failed or the command could not start. */
  error?: string;
  /** The guest confirmed that this command did not start. */
  neverStarted?: true;
  stdout: string;
  stderr: string;
  /** Whether collected output reached the cap and was cut. */
  truncated: { stdout: boolean; stderr: boolean };
  /**
   * The command's root process and the processes placed on other members while it ran that had exited when the
   * command settled. A later exit appears only in the span's report.
   */
  processes: SpanProcessRecord[];
}

async function* once(bytes: Uint8Array) {
  yield bytes;
}

/** Run one command in the span's origin, as machine.run runs one in a guest, and wait for it to end. */
export async function runOnSpan(span: Span, command: string, args: readonly string[] = [], options: SpanRunOptions = {}): Promise<SpanCommandResult> {
  const { stdin, env = {}, cwd = "", onStdout, onStderr, signal, background = false } = options;
  signal?.throwIfAborted();
  const collected = captureOutput();
  const callbacks = { 1: onStdout, 2: onStderr };
  const { exit, records } = await span.run({ path: command, argv: [command, ...args], cwd,
    env: Object.entries(env).map(([key, value]) => `${key}=${value}`) }, {
    background,
    ...(stdin !== undefined && { input: () => typeof stdin === "string" ? once(new TextEncoder().encode(stdin))
      : stdin instanceof Uint8Array ? once(stdin) : stdin }),
    async output(fd, bytes) {
      const callback = callbacks[fd];
      if (callback) await callback(bytes);
      else collected.append(fd === 1 ? "stdout" : "stderr", bytes);
    },
    ...(signal && { signal }),
  });
  signal?.throwIfAborted();
  return { exitCode: "status" in exit ? exit.status : null, signal: "signal" in exit ? exit.signal : null,
    ...("error" in exit && exit), ...collected.finish(), processes: records };
}
