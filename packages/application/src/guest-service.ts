import { addAbortListener } from "node:events";
import type { SpanCommandResult, SpanRunOptions } from "@fabric/client/span-run";
import { decodeJsonText, parseCapabilityDescriptor, parseSha256, validateAgainstSchema } from "@fabric/contract";
import type { CapabilityDescriptor, JsonValue } from "@fabric/contract";
import { peerSmallBytes } from "@fabric/contract/peer";
import { ApplicationError, applicationValue } from "./errors.ts";
import { DEFAULT_REQUEST_TIMEOUT_MS } from "./transport.ts";
import type { ApplicationCallOptions, ApplicationModuleContext, ApplicationModuleRequest, LoadedApplicationCapability } from "./types.ts";

export interface GuestServiceRunner {
  run(command: string, args: readonly string[], options: SpanRunOptions): Promise<
    Pick<SpanCommandResult, "exitCode" | "error">
  >;
}

export interface GuestServiceOptions {
  readonly runner: GuestServiceRunner;
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd?: string;
  readonly descriptor: CapabilityDescriptor;
  /** Release identity assigned by the caller who provides the guest command. */
  readonly release: string;
}

export interface LoadedGuestService extends LoadedApplicationCapability {
  stream(verb: string, input: unknown, options?: ApplicationCallOptions): AsyncIterable<JsonValue>;
}

type Request =
  | { type: "call" | "start"; id: number; verb: string; input: JsonValue }
  | { type: "next" | "cancel"; id: number };

type Reply = { type: "value" | "item"; value: JsonValue } | { type: "end" | "error" };

interface Exchange {
  readonly id: number;
  readonly streaming: boolean;
  waiting: PromiseWithResolvers<Reply> | undefined;
  cancelling: PromiseWithResolvers<void> | undefined;
  binding: Disposable | undefined;
}

const maxActive = 32;
const done = { done: true, value: undefined } as const;

function protocolError() {
  return new ApplicationError("guest-protocol", "Invalid guest service protocol frame.");
}

/**
 * Starts one persistent guest command per application instance. The supplied session stays caller-owned.
 *
 * Both directions use UTF-8 NDJSON with at most 64 KiB before each LF. The guest first sends {"type":"ready","version":1}.
 * Each request includes a numeric id. "call" and "start" also include verb and input. "call" returns "value".
 * Each "start" and "next" returns one "item" or "end". Replies echo the id, and "value" and "item" carry a value.
 * A call or pull can return "error" to end that id. "cancel" returns "cancelled" after cleanup, including when
 * the final reply crossed the cancel. No replies may follow "cancelled". Diagnostics belong on stderr.
 */
export function createGuestServiceLoader(options: GuestServiceOptions):
  (request: ApplicationModuleRequest, context: ApplicationModuleContext) => Promise<LoadedGuestService> {
  const { runner, command } = options;
  const args = [...(options.args ?? [])];
  const env = options.env === undefined ? undefined : { ...options.env };
  const cwd = options.cwd;
  const descriptor = applicationValue(parseCapabilityDescriptor(options.descriptor), "invalid-contract");
  const release = applicationValue(parseSha256(options.release), "invalid-release");
  return async (request, context) => {
    if (request.capability !== descriptor.id ||
      (request.release !== undefined && request.release !== release) ||
      (request.contractVersion !== undefined && request.contractVersion !== descriptor.contract)) {
      throw new ApplicationError("service-mismatch", "Guest command does not provide the requested capability.");
    }
    context.signal.throwIfAborted();
    return openGuest(runner, command, args, {
      ...(env === undefined ? {} : { env }),
      ...(cwd === undefined ? {} : { cwd }),
    }, descriptor, release, context.signal);
  };
}

async function openGuest(runner: GuestServiceRunner, command: string, args: readonly string[],
  options: Pick<SpanRunOptions, "env" | "cwd">, descriptor: CapabilityDescriptor, release: string,
  signal: AbortSignal): Promise<LoadedGuestService> {
  const lifetime = new AbortController();
  const ready = Promise.withResolvers<void>();
  const active = new Map<number, Exchange>();
  const outgoing: Uint8Array[] = [];
  const encoder = new TextEncoder();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const line = new Uint8Array(peerSmallBytes);
  let filled = 0;
  let wake = Promise.withResolvers<void>();
  let started = false;
  let lastId = 0;

  const abort = addAbortListener(signal, () => stop(signal.reason));

  function stop(reason: unknown) {
    if (lifetime.signal.aborted) return;
    lifetime.abort(reason);
    abort[Symbol.dispose]();
    ready.reject(reason);
    for (const exchange of active.values()) {
      exchange.binding?.[Symbol.dispose]();
      exchange.waiting?.reject(reason);
      exchange.cancelling?.reject(reason);
    }
    active.clear();
    outgoing.length = 0;
    wake.resolve();
  }

  async function* stdin() {
    while (!lifetime.signal.aborted) {
      const bytes = outgoing.shift();
      if (bytes !== undefined) yield bytes;
      else await wake.promise;
    }
  }

  function send(request: Request) {
    lifetime.signal.throwIfAborted();
    const bytes = encoder.encode(JSON.stringify(request) + "\n");
    if (bytes.byteLength > peerSmallBytes + 1) {
      throw new ApplicationError("invalid-input", "Guest service request exceeds 64 KiB.");
    }
    if (outgoing.length >= maxActive * 2) {
      const error = protocolError();
      stop(error);
      throw error;
    }
    outgoing.push(bytes);
    const waiting = wake;
    wake = Promise.withResolvers<void>();
    waiting.resolve();
  }

  function receive(frame: JsonValue) {
    if (frame === null || typeof frame !== "object" || !("type" in frame)) throw protocolError();
    const fields = Object.keys(frame).length;
    if (!started) {
      if (frame.type !== "ready" || fields !== 2 || !("version" in frame) || frame.version !== 1) throw protocolError();
      started = true;
      ready.resolve();
      return;
    }
    if (!("id" in frame) || typeof frame.id !== "number") throw protocolError();
    const exchange = active.get(frame.id);
    if (exchange === undefined) throw protocolError();

    if (frame.type === "cancelled") {
      if (fields !== 2 || exchange.cancelling === undefined) throw protocolError();
      active.delete(exchange.id);
      exchange.cancelling.resolve();
      return;
    }

    const waiting = exchange.waiting;
    if (waiting === undefined) throw protocolError();
    let reply: Reply;
    if ((frame.type === "end" && exchange.streaming || frame.type === "error") && fields === 2) {
      reply = { type: frame.type };
    } else if ((frame.type === "item" && exchange.streaming || frame.type === "value" && !exchange.streaming) &&
      fields === 3 && "value" in frame && frame.value !== undefined) {
      reply = { type: frame.type, value: frame.value };
    } else {
      throw protocolError();
    }

    exchange.waiting = undefined;
    if (exchange.cancelling !== undefined) return;
    if (reply.type !== "item") {
      active.delete(exchange.id);
      exchange.binding?.[Symbol.dispose]();
    }
    waiting.resolve(reply);
  }

  function stdout(chunk: Uint8Array) {
    if (lifetime.signal.aborted) return;
    try {
      let offset = 0;
      while (offset < chunk.byteLength) {
        const newline = chunk.indexOf(10, offset);
        const end = newline === -1 ? chunk.byteLength : newline;
        if (filled + end - offset > line.byteLength) throw protocolError();
        line.set(chunk.subarray(offset, end), filled);
        filled += end - offset;
        if (newline === -1) break;
        const parsed = decodeJsonText(decoder.decode(line.subarray(0, filled)), { maxBytes: line.byteLength });
        if (!parsed.ok) throw protocolError();
        filled = 0;
        receive(parsed.value);
        offset = end + 1;
      }
    } catch {
      stop(protocolError());
    }
  }

  const failed = () => new ApplicationError("guest-exit", "Guest service command ended.");
  const cleanupFailed = () => new ApplicationError("guest-cleanup", "Guest service command termination could not be confirmed.");
  const finished = Promise.resolve().then(() => {
    lifetime.signal.throwIfAborted();
    return runner.run(command, args, { ...options, stdin: stdin(), onStdout: stdout, signal: lifetime.signal });
  }).then(result => {
    if (!lifetime.signal.aborted) stop(filled === 0 ? failed() : protocolError());
    else if (result.error !== undefined) throw cleanupFailed();
  }, error => {
    if (!lifetime.signal.aborted) stop(failed());
    else if (error !== lifetime.signal.reason) throw cleanupFailed();
  });
  void finished.catch(() => {});

  function begin(type: "call" | "start", verb: string, input: JsonValue) {
    if (active.size >= maxActive) throw new ApplicationError("guest-busy", "Guest service has 32 active requests.");
    const id = ++lastId;
    const waiting = Promise.withResolvers<Reply>();
    const exchange: Exchange = { id, streaming: type === "start", waiting, cancelling: undefined, binding: undefined };
    send({ type, id, verb, input });
    active.set(id, exchange);
    return { exchange, reply: waiting.promise };
  }

  async function cancel(exchange: Exchange, reason: unknown): Promise<void> {
    if (active.get(exchange.id) !== exchange) return;
    if (exchange.cancelling !== undefined) return exchange.cancelling.promise;
    send({ type: "cancel", id: exchange.id });
    exchange.binding?.[Symbol.dispose]();
    exchange.waiting?.reject(reason);
    exchange.cancelling = Promise.withResolvers<void>();
    const deadline = setTimeout(() => {
      stop(new ApplicationError("guest-cancel-timeout", "Guest did not confirm cancellation. Stopping the service."));
    }, DEFAULT_REQUEST_TIMEOUT_MS);
    try { await exchange.cancelling.promise; }
    finally { clearTimeout(deadline); }
  }

  function bindAbort(exchange: Exchange, callSignal?: AbortSignal) {
    if (!callSignal) return;
    const onAbort = () => { void cancel(exchange, callSignal.reason).catch(() => {}); };
    exchange.binding = addAbortListener(callSignal, onAbort);
    if (callSignal.aborted) onAbort();
  }

  function verbFor(name: string, streaming: boolean) {
    lifetime.signal.throwIfAborted();
    const verb = descriptor.verbs.find(verb => verb.name === name);
    if (verb === undefined || (verb.stream === true) !== streaming) {
      throw new ApplicationError("unknown-verb", `Guest service has no ${streaming ? "streaming" : "unary"} verb ${name}.`);
    }
    return verb;
  }

  function guestError() {
    return new ApplicationError("guest-call", "Guest service request failed.");
  }

  const instance = {
    async invoke(name: string, input: unknown, callOptions?: ApplicationCallOptions) {
      const signal = callOptions?.signal;
      signal?.throwIfAborted();
      const verb = verbFor(name, false);
      const { exchange, reply } = begin("call", name, applicationValue(validateAgainstSchema(verb.input, input), "invalid-input"));
      bindAbort(exchange, signal);
      const response = await reply;
      signal?.throwIfAborted();
      lifetime.signal.throwIfAborted();
      if (response.type !== "value") throw guestError();
      return applicationValue(validateAgainstSchema(verb.output, response.value), "invalid-output");
    },

    stream(name: string, input: unknown, callOptions?: ApplicationCallOptions): AsyncIterable<JsonValue> {
      return {
        [Symbol.asyncIterator]() {
          const signal = callOptions?.signal;
          let exchange: Exchange | undefined;
          let closed = false;
          let pulling = false;

          return {
            async next() {
              if (closed) return done;
              if (pulling) throw new ApplicationError("guest-busy", "Guest stream already has a pending pull.");
              pulling = true;
              try {
                signal?.throwIfAborted();
                const verb = verbFor(name, true);
                let reply: Promise<Reply>;
                if (exchange === undefined) {
                  const opened = begin("start", name, applicationValue(validateAgainstSchema(verb.input, input), "invalid-input"));
                  exchange = opened.exchange;
                  reply = opened.reply;
                  bindAbort(exchange, signal);
                } else {
                  const waiting = Promise.withResolvers<Reply>();
                  send({ type: "next", id: exchange.id });
                  exchange.waiting = waiting;
                  reply = waiting.promise;
                }
                const response = await reply;
                signal?.throwIfAborted();
                lifetime.signal.throwIfAborted();
                if (closed || response.type === "end") {
                  closed = true;
                  return done;
                }
                if (response.type !== "item") throw guestError();
                return { done: false, value: applicationValue(validateAgainstSchema(verb.output, response.value), "invalid-output") };
              } catch (error) {
                closed = true;
                if (exchange !== undefined) void cancel(exchange, error).catch(() => {});
                throw error;
              } finally {
                pulling = false;
              }
            },

            async return() {
              closed = true;
              if (exchange !== undefined) {
                await cancel(exchange, new ApplicationError("guest-cancelled", "Guest stream was returned."));
              }
              return done;
            },
          };
        },
      };
    },

    close() {
      stop(new ApplicationError("guest-closed", "Guest service was closed."));
      return finished;
    },
  };

  try {
    await ready.promise;
    lifetime.signal.throwIfAborted();
  } catch (error) {
    await finished;
    throw error;
  }
  return { release, contractVersion: descriptor.contract, descriptor, instance, ...instance };
}
