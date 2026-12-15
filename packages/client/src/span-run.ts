import type { Span, SpanProcessRecord } from "./span.ts";

/** Collected output keeps at most this many characters of each stream, the cap a fleet job outcome keeps. */
const spanOutputCap = 1_048_576;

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

function collector() {
  // The text keeps a leading byte order mark, as the bytes the program wrote do.
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  let text = "";
  let truncated = false;
  const cut = () => {
    if (text.length <= spanOutputCap) return;
    // A cut between the halves of a surrogate pair would leave half a character.
    const end = /[\uD800-\uDBFF]/.test(text[spanOutputCap - 1]!) ? spanOutputCap - 1 : spanOutputCap;
    text = text.slice(0, end);
    truncated = true;
  };
  return {
    add(bytes: Uint8Array) {
      if (truncated) return;
      text += decoder.decode(bytes, { stream: true });
      cut();
    },
    finish() {
      if (!truncated) {
        text += decoder.decode();
        cut();
      }
      return { text, truncated };
    },
  };
}

async function* once(bytes: Uint8Array) {
  yield bytes;
}

/** Run one command in the span's origin, as machine.run runs one in a guest, and wait for it to end. */
export async function runOnSpan(span: Span, command: string, args: readonly string[] = [], options: SpanRunOptions = {}): Promise<SpanCommandResult> {
  const { stdin, env = {}, cwd = "", onStdout, onStderr, signal } = options;
  signal?.throwIfAborted();
  const collected = { 1: collector(), 2: collector() };
  const callbacks = { 1: onStdout, 2: onStderr };
  const { exit, records } = await span.run({ path: command, argv: [command, ...args], cwd,
    env: Object.entries(env).map(([key, value]) => `${key}=${value}`) }, {
    ...(stdin !== undefined && { input: () => typeof stdin === "string" ? once(new TextEncoder().encode(stdin))
      : stdin instanceof Uint8Array ? once(stdin) : stdin }),
    async output(fd, bytes) {
      const callback = callbacks[fd];
      if (callback) await callback(bytes);
      else collected[fd].add(bytes);
    },
    ...(signal && { signal }),
  });
  signal?.throwIfAborted();
  const stdout = collected[1].finish(), stderr = collected[2].finish();
  return { exitCode: "status" in exit ? exit.status : null, signal: "signal" in exit ? exit.signal : null,
    ...("error" in exit && exit), stdout: stdout.text, stderr: stderr.text,
    truncated: { stdout: stdout.truncated, stderr: stderr.truncated }, processes: records };
}
