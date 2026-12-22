import { decodeJsonText } from "@fabric/contract";
import type { JobSink } from "@fabric/contract";
import { isRecord } from "@fabric/contract/wire";
import { replyEnd, replyLimit, replyStart } from "./machine-wire.ts";

export type Settled = { type: "return"; value: unknown } | { type: "throw"; reason: unknown };

function invalid(detail: string): never {
  throw new Error(`Invalid reply from the machine: ${detail}.`);
}

const builtIn = new Map<unknown, ErrorConstructor>(
  [EvalError, RangeError, ReferenceError, SyntaxError, TypeError, URIError].map(type => [type.name, type]));

function decodeThrown(thrown: unknown, depth = 0): unknown {
  if (!isRecord(thrown) || depth > 8) invalid("unknown error");
  if (!Object.hasOwn(thrown, "error")) return thrown.value;
  const { error } = thrown;
  if (!isRecord(error) || typeof error.name !== "string" || typeof error.message !== "string") invalid("unnamed error");
  const result = new (builtIn.get(error.name) ?? Error)(error.message,
    error.cause === undefined ? undefined : { cause: decodeThrown(error.cause, depth + 1) });
  const define = (key: string, value: unknown, enumerable = false) =>
    Object.defineProperty(result, key, { value, enumerable, configurable: true, writable: true });
  if (result.name !== error.name) define("name", error.name);
  if (typeof error.stack === "string") define("stack", error.stack);
  if (isRecord(error.fields)) for (const [key, value] of Object.entries(error.fields)) if (!(key in result)) define(key, value, true);
  return result;
}

function decodeReply(text: string): Settled | { type: "yield"; value: unknown } {
  const decoded = decodeJsonText(text, { maxBytes: replyLimit });
  if (!decoded.ok) invalid(decoded.error.message);
  const reply = decoded.value;
  if (isRecord(reply) && (reply.type === "return" || reply.type === "yield")) return { type: reply.type, value: reply.value };
  if (isRecord(reply) && reply.type === "throw") return { type: "throw", reason: decodeThrown(reply.thrown) };
  invalid("unknown type");
}

interface ReplySinks {
  readonly output?: JobSink | undefined;
  /** Takes one item. The next is read when it settles. */
  readonly item?: (value: unknown) => void | Promise<void>;
}

/** Take the reply out of a job's stdout and pass on the rest, which is the function's own output. */
export function replyReader(nonce: string, { output, item }: ReplySinks) {
  const start = Buffer.from(replyStart(nonce)), end = Buffer.from(replyEnd);
  let pending = Buffer.alloc(0);
  let within = false;
  let settled: Settled | undefined;
  /** How many of the last bytes may be the beginning of a mark. */
  function partial() {
    for (let size = Math.min(start.length - 1, pending.length); size > 0; size--) {
      if (pending.subarray(-size).equals(start.subarray(0, size))) return size;
    }
    return 0;
  }
  async function pass(size: number) {
    const bytes = pending.subarray(0, size);
    pending = pending.subarray(size);
    if (size) await output?.(bytes);
  }
  return {
    async write(bytes: Uint8Array) {
      pending = Buffer.concat([pending, bytes]);
      for (;;) {
        if (!within) {
          const at = pending.indexOf(start);
          if (at < 0) return pass(pending.length - partial());
          await pass(at);
          pending = pending.subarray(start.length);
          within = true;
        }
        const stop = pending.indexOf(end);
        if (stop < 0) {
          if (pending.length > replyLimit + end.length) invalid("too large");
          return;
        }
        if (settled) invalid("one after the last");
        const reply = decodeReply(pending.toString("utf8", 0, stop));
        pending = pending.subarray(stop + end.length);
        within = false;
        if (reply.type === "yield") await item?.(reply.value);
        else settled = reply;
      }
    },
    async finish() {
      if (!within) await pass(pending.length);
      return settled;
    },
  };
}
