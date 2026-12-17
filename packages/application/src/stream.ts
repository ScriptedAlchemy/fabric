import { untilAbort } from "@fabric/client/abort";
import { validateAgainstSchema } from "@fabric/contract";
import type { CapabilityDescriptor, JsonValue } from "@fabric/contract";
import { ApplicationError, applicationValue } from "./errors.ts";
import type { ApplicationCallOptions } from "./types.ts";

/** The service, capability or observer a stream belongs to. */
export interface StreamOwner {
  /** Ends the stream when its owner goes away. */
  readonly signal: AbortSignal;
  /** Receives a promise that settles, and never rejects, once the producer has been returned. */
  hold?(ended: Promise<void>): void;
}

export interface StreamStart<S, T> {
  /** The producer's result. Anything but an async iterable is refused as invalid output. */
  readonly source: AsyncIterable<S>;
  item(value: S): T;
}

const done: IteratorReturnResult<undefined> = Object.freeze({ done: true, value: undefined });

function iterate<S>(source: AsyncIterable<S>): AsyncIterator<S> {
  const open: unknown = typeof source === "object" && source !== null ? Reflect.get(source, Symbol.asyncIterator) : undefined;
  if (typeof open !== "function") throw new ApplicationError("invalid-output", "A streaming verb must return an async iterable.");
  return open.call(source);
}

/**
 * A single-use stream. `start` runs on the first pull, so every failure arrives through iteration,
 * and each item is checked as it is pulled. The producer is returned exactly once: when a pull
 * fails, the caller returns the iterator, or the call or owner signal aborts, pulled or not.
 * The producer's signal aborts only for a cancellation, never for a return between pulls.
 */
export function lazyStream<S, T>(
  start: (signal: AbortSignal) => StreamStart<S, T> | Promise<StreamStart<S, T>>,
  options: ApplicationCallOptions = {},
  owner?: StreamOwner,
): AsyncIterable<T> {
  const outside = AbortSignal.any([options.signal, owner?.signal].filter(item => item !== undefined));
  const dropped = new AbortController();
  const signal = AbortSignal.any([dropped.signal, outside]);
  const finished = Promise.withResolvers<void>();
  let opening: Promise<{ readonly iterator: AsyncIterator<S>; item(value: S): T }> | undefined;
  let pulling = false;
  let exhausted = false;
  let ownerOrCallerAborted = false;
  let ended: Promise<void> | undefined;

  const end = (): Promise<void> => ended ??= (async () => {
    outside.removeEventListener("abort", cancel);
    const opened = await opening?.catch(() => undefined);
    if (opened !== undefined && !exhausted) await opened.iterator.return?.();
  })().finally(finished.resolve);
  const cancel = () => {
    ownerOrCallerAborted = true;
    void end().catch(() => undefined);
  };

  const stream: AsyncIterator<T, undefined> & AsyncIterable<T> = {
    [Symbol.asyncIterator]: () => stream,
    async next() {
      if (ended !== undefined) {
        if (ownerOrCallerAborted) throw outside.reason;
        return done;
      }
      if (opening === undefined) {
        outside.throwIfAborted();
        outside.addEventListener("abort", cancel, { once: true });
        owner?.hold?.(finished.promise);
        opening = Promise.resolve().then(() => start(signal)).then(({ source, item }) => ({ iterator: iterate(source), item }));
      }
      const current = opening;
      if (pulling) throw new ApplicationError("stream-busy", "Application stream already has a pending pull");
      pulling = true;
      try {
        const result = await untilAbort(async (): Promise<IteratorResult<T, undefined>> => {
          const opened = await current;
          signal.throwIfAborted();
          const pulled = await opened.iterator.next();
          if (pulled.done !== true) return { done: false, value: opened.item(pulled.value) };
          exhausted = true;
          return done;
        }, signal);
        if (result.done === true) await end();
        return result;
      } catch (error) {
        if (!ownerOrCallerAborted) await end().catch(() => undefined);
        throw error;
      } finally {
        pulling = false;
      }
    },
    async return() {
      if (pulling) dropped.abort(new ApplicationError("stream-closed", "The stream was returned during a pull"));
      await end();
      return done;
    },
  };
  return stream;
}

/** Finds a streaming verb and checks its input. `item` checks one produced value against the item schema. */
export function streamCall(descriptor: CapabilityDescriptor, verb: string, input: unknown): {
  readonly input: JsonValue;
  item(value: unknown): JsonValue;
} {
  const declared = descriptor.verbs.find(item => item.name === verb);
  if (declared?.stream !== true) throw new ApplicationError("unknown-verb", `${descriptor.id} has no streaming verb ${verb}`);
  return {
    input: applicationValue(validateAgainstSchema(declared.input, input), "invalid-input"),
    item: value => applicationValue(validateAgainstSchema(declared.output, value), "invalid-output"),
  };
}
