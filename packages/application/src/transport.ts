import { randomUUID } from "node:crypto";
import { untilAbort } from "@fabric/client/abort";
import { validateAgainstSchema } from "@fabric/contract";
import type { JsonValue, ParseResult } from "@fabric/contract";
import { field } from "@fabric/contract/wire";
import {
  parseApplicationHostDescription, parseApplicationHostRequest, parseApplicationHostResponse,
  parseApplicationServiceInfo, parseApplicationStreamCursor, parseApplicationStreamItem,
} from "@fabric/contract/application";
import type { ApplicationHostDescription, ApplicationHostRequest, ApplicationHostResponse } from "@fabric/contract/application";
import type { ApplicationHost, ApplicationServiceInfo } from "./types.ts";
import { ApplicationCreateNotSent, createBeforeDispatch } from "./errors.ts";

export const DEFAULT_MESSAGE_BYTES = 1024 * 1024;
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_PENDING = 256;

export function parsed<T>(result: ParseResult<T>): T {
  if (!result.ok) throw new TypeError(`${result.error.path}: ${result.error.message}`);
  return result.value;
}

/** A create that carries a creation identity, whose dispatch the caller must know about. */
export function managedCreate(request: ApplicationHostRequest): boolean {
  return request.operation === "create" && request.request.creation !== undefined;
}

export function hostDescription(host: ApplicationHost): ApplicationHostDescription {
  return parsed(parseApplicationHostDescription({ id: host.id, kind: host.kind, resources: [...host.resources] }));
}

export function positiveLimit(value: number | undefined, fallback: number, name: string): number {
  const limit = value ?? fallback;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 2 ** 31 - 1) throw new TypeError(`${name} must be a positive safe integer no larger than 2^31 - 1`);
  return limit;
}

export function messageLimits(options: { readonly maxMessageBytes?: number | undefined; readonly maxPending?: number | undefined }) {
  return {
    maxBytes: positiveLimit(options.maxMessageBytes, DEFAULT_MESSAGE_BYTES, "maxMessageBytes"),
    maxPending: positiveLimit(options.maxPending, DEFAULT_MAX_PENDING, "maxPending"),
  };
}

export function messageText(value: unknown, maxBytes: number): string {
  const text = JSON.stringify(value);
  if (text === undefined || Buffer.byteLength(text) > maxBytes) throw new RangeError(`Application message exceeds ${maxBytes} bytes`);
  return text;
}

export function responseValue(response: ApplicationHostResponse, id: string): JsonValue {
  if (response.id !== id) throw new Error("Application response has a different request id");
  if (response.ok) return response.result;
  const error = new Error(response.error.message);
  error.name = response.error.name;
  if (response.error.code !== undefined) Object.defineProperty(error, "code", { value: response.error.code, enumerable: true });
  if (response.error.creationRefused) throw new ApplicationCreateNotSent(error);
  throw error;
}

export function resultResponse(id: string, value: unknown): ApplicationHostResponse {
  return parsed(parseApplicationHostResponse({ schema: 1, id, ok: true, result: value }));
}

export function errorResponse(id: string, cause: unknown): ApplicationHostResponse {
  let message = "Application request failed";
  let name = "Error";
  let code: string | undefined;
  const creationRefused = cause instanceof ApplicationCreateNotSent;
  if (cause instanceof ApplicationCreateNotSent) cause = cause.cause;
  try {
    message = (cause instanceof Error ? cause.message : String(cause)).slice(0, 4096).toWellFormed();
    if (cause instanceof Error) name = cause.name.slice(0, 128).toWellFormed() || "Error";
    const candidate = field(cause, "code");
    if (typeof candidate === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(candidate)) code = candidate;
  } catch { /* An error thrown by trusted plugin code can itself have throwing getters. */ }
  return { schema: 1, id, ok: false, error: { name, message, ...(code === undefined ? {} : { code }),
    ...(creationRefused ? { creationRefused: true } : {}) } };
}

export async function dispatchApplicationRequest(host: ApplicationHost, request: ApplicationHostRequest, signal: AbortSignal,
  streams: ApplicationStreams, session: ApplicationStreamSession): Promise<ApplicationHostResponse> {
  createBeforeDispatch(managedCreate(request), () => signal.throwIfAborted());
  let result: unknown;
  switch (request.operation) {
    case "describe": result = hostDescription(host); break;
    case "create": result = parsed(parseApplicationServiceInfo(await host.create(request.request, { signal }))); break;
    case "cancel-create":
      if (host.cancelCreate === undefined) throw new Error("The host cannot reconcile an uncertain application create");
      await host.cancelCreate(request.name, request.creation);
      result = null;
      break;
    case "inspect": result = parsed(parseApplicationServiceInfo(await host.inspect(request.name))); break;
    case "invoke": result = await host.invoke(request.name, request.verb, request.input, { signal }); break;
    case "stream-open": return streams.open(host, request, session);
    case "stream-next": return streams.next(request.id, request.cursor, signal, session);
    case "stream-cancel": streams.cancel(request.cursor, session); result = null; break;
    case "close": await host.close(request.name); result = null; break;
    case "retain": await host.retain(request.name, request.owner, { signal }); result = null; break;
    case "release": await host.release(request.name, request.owner, { signal }); result = null; break;
    case "cancel":
    case "shutdown": throw new TypeError("This is a transport control message");
  }
  return resultResponse(request.id, result);
}

interface ApplicationStreamSession {
  readonly identity: object | string;
  readonly signal: AbortSignal;
}

interface OpenApplicationStream {
  readonly owner: ApplicationStreamSession;
  readonly controller: AbortController;
  readonly start: () => AsyncIterator<JsonValue>;
  readonly onDisconnect: () => void;
  iterator?: AsyncIterator<JsonValue>;
  idle?: NodeJS.Timeout;
  pull?: Promise<IteratorResult<JsonValue>>;
  cleanup?: Promise<void>;
}

/** One bounded cursor registry per server. A cursor only advances for its original session. */
export class ApplicationStreams {
  readonly #entries = new Map<string, OpenApplicationStream>();
  readonly #maxPending: number;
  readonly #maxBytes: number;

  constructor(maxPending: number, maxBytes: number) {
    this.#maxPending = maxPending;
    this.#maxBytes = maxBytes;
  }

  #idle(cursor: string) {
    return setTimeout(() => this.#cancel(cursor, new Error("Application stream expired while waiting for a pull")),
      DEFAULT_REQUEST_TIMEOUT_MS).unref();
  }

  #finish(cursor: string, stream: OpenApplicationStream) {
    clearTimeout(stream.idle);
    stream.owner.signal.removeEventListener("abort", stream.onDisconnect);
    this.#entries.delete(cursor);
  }

  #cancel(cursor: string, reason: unknown) {
    const stream = this.#entries.get(cursor);
    if (stream === undefined || stream.cleanup !== undefined) return;
    clearTimeout(stream.idle);
    stream.cleanup = Promise.allSettled([stream.pull, Promise.resolve().then(() => stream.iterator?.return?.())])
      .then(() => this.#finish(cursor, stream));
    stream.controller.abort(reason);
  }

  open(host: ApplicationHost, request: ApplicationHostRequest & { readonly operation: "invoke" | "stream-open" },
    session: ApplicationStreamSession): ApplicationHostResponse {
    session.signal.throwIfAborted();
    const stream = host.stream?.bind(host);
    if (stream === undefined) throw new TypeError("This application host does not support streams");
    if (this.#entries.size >= this.#maxPending) throw new Error("Application host has too many open streams");
    const cursor = randomUUID();
    const reply = resultResponse(request.id, cursor);
    messageText(reply, this.#maxBytes);
    const controller = new AbortController();
    const start = () => stream(request.name, request.verb, request.input, { signal: controller.signal })[Symbol.asyncIterator]();
    const onDisconnect = () => this.#cancel(cursor, session.signal.reason);
    this.#entries.set(cursor, { owner: session, controller, start, onDisconnect, idle: this.#idle(cursor) });
    session.signal.addEventListener("abort", onDisconnect, { once: true });
    return reply;
  }

  async next(id: string, cursor: string, signal: AbortSignal, session: ApplicationStreamSession): Promise<ApplicationHostResponse> {
    const stream = this.#entries.get(cursor);
    if (stream?.owner.identity !== session.identity || stream.cleanup !== undefined) throw new Error("Application stream is unavailable in this session");
    if (stream.pull !== undefined) throw new Error("Application stream already has a pending pull");
    clearTimeout(stream.idle);
    const pullSignal = AbortSignal.any([signal, stream.controller.signal]);
    const pull = Promise.resolve().then(() => {
      pullSignal.throwIfAborted();
      stream.iterator ??= stream.start();
      return stream.iterator.next();
    });
    stream.pull = pull;
    try {
      const item = await untilAbort(() => pull, pullSignal);
      pullSignal.throwIfAborted();
      const reply = resultResponse(id, item.done ? { done: true } : { done: false, value: item.value });
      messageText(reply, this.#maxBytes);
      if (item.done) this.#finish(cursor, stream);
      else stream.idle = this.#idle(cursor);
      return reply;
    } catch (error) {
      this.#cancel(cursor, error);
      throw error;
    } finally {
      delete stream.pull;
    }
  }

  cancel(cursor: string, session: ApplicationStreamSession) {
    if (this.#entries.get(cursor)?.owner.identity === session.identity) this.#cancel(cursor, new Error("Application observer cancelled the stream"));
  }
}

export interface ApplicationExchange {
  (request: ApplicationHostRequest, signal?: AbortSignal): Promise<JsonValue>;
}

/** Lifecycle belongs to the adapter: HTTP disconnects, while a worker owns its host. */
export function remoteApplicationHost(
  description: ApplicationHostDescription,
  kind: Exclude<ApplicationHost["kind"], "local">,
  exchange: ApplicationExchange,
  disconnect: () => void | Promise<void>,
  streamExchange: () => ApplicationExchange = () => exchange,
): ApplicationHost {
  const services = new Map<string, ApplicationServiceInfo>();
  const lifetime = new AbortController();
  const streams = new Set<() => Promise<IteratorResult<JsonValue>>>();
  let disposed: Promise<void> | undefined;
  let closing = false;

  async function request(fields: Record<string, unknown>, signal?: AbortSignal, managedCreate = false, send = exchange): Promise<JsonValue> {
    const message = createBeforeDispatch(managedCreate, () => {
      lifetime.signal.throwIfAborted();
      if (closing && fields.operation !== "stream-cancel") throw new Error("Application host connection is closing");
      signal?.throwIfAborted();
      return parsed(parseApplicationHostRequest({ schema: 1, id: randomUUID(), ...fields }));
    });
    return send(message, signal === undefined ? lifetime.signal : AbortSignal.any([lifetime.signal, signal]));
  }

  function info(value: unknown, name: string): ApplicationServiceInfo {
    const service = parsed(parseApplicationServiceInfo(value));
    if (service.host !== description.id || service.name !== name) throw new Error("Application response names a different service or host");
    const previous = services.get(name);
    if (previous !== undefined && (previous.release !== service.release || previous.capability !== service.capability || previous.contractVersion !== service.contractVersion)) {
      throw new Error("Application service identity changed; existing observers cannot follow a new release");
    }
    services.set(name, service);
    return service;
  }

  async function inspect(name: string, signal?: AbortSignal): Promise<ApplicationServiceInfo> {
    return info(await request({ operation: "inspect", name }, signal), name);
  }

  async function empty(fields: Record<string, unknown>, signal?: AbortSignal): Promise<void> {
    if (await request(fields, signal) !== null) throw new TypeError(`Application ${String(fields.operation)} returned an unexpected result`);
  }

  async function verbFor(name: string, verb: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const service = services.get(name) ?? await inspect(name, signal);
    const contract = service.descriptor.verbs.find(entry => entry.name === verb);
    if (contract === undefined) throw new TypeError(`Unknown application verb ${verb}`);
    return contract;
  }

  return {
    id: description.id,
    kind,
    resources: Object.freeze([...description.resources]),
    async create(spec, options = {}) {
      const service = info(await request({ operation: "create", request: spec }, options.signal, spec.creation !== undefined), spec.name);
      if (service.capability !== spec.capability || (spec.release !== undefined && spec.release !== service.release) ||
        (spec.contractVersion !== undefined && spec.contractVersion !== service.contractVersion)) {
        throw new Error("Application response does not match the requested capability, release, or contract");
      }
      return service;
    },
    cancelCreate: (name, creation) => empty({ operation: "cancel-create", name, creation }),
    inspect,
    async invoke(name, verb, input, options = {}) {
      const contract = await verbFor(name, verb, options.signal);
      if (contract.stream) throw new TypeError(`Application verb ${verb} requires streaming`);
      const validated = parsed(validateAgainstSchema(contract.input, input));
      const result = await request({ operation: "invoke", name, verb, input: validated }, options.signal);
      return parsed(validateAgainstSchema(contract.output, result));
    },
    stream(name, verb, input, options = {}) {
      return {
        [Symbol.asyncIterator]() {
          const controller = new AbortController();
          const signal = options.signal === undefined ? controller.signal : AbortSignal.any([controller.signal, options.signal]);
          const send = streamExchange();
          const done = { done: true, value: undefined } as const;
          let pull: Promise<IteratorResult<JsonValue>> | undefined;
          let opened: { cursor: string; contract: Awaited<ReturnType<typeof verbFor>> } | undefined;
          let idle: NodeJS.Timeout | undefined;
          let finished = false;
          let cancellation: Promise<unknown> | undefined;
          let returned = false;

          function finish(cancel: boolean) {
            if (finished) return;
            finished = true;
            clearTimeout(idle);
            signal.removeEventListener("abort", cancelIfIdle);
            const forget = () => { streams.delete(stop); };
            if (cancel && opened !== undefined) {
              cancellation = request({ operation: "stream-cancel", cursor: opened.cursor }, undefined, false, send)
                .catch(() => undefined).finally(forget);
            } else forget();
          }

          function cancelIfIdle() {
            if (pull === undefined) finish(true);
          }

          async function stop() {
            controller.abort(new Error("Application observer closed the stream"));
            await pull?.catch(() => undefined);
            finish(true);
            await cancellation;
            return done;
          }

          async function next(): Promise<IteratorResult<JsonValue>> {
            try {
              if (opened === undefined) {
                const contract = await verbFor(name, verb, signal);
                if (!contract.stream) throw new TypeError(`Application verb ${verb} is unary`);
                const validated = parsed(validateAgainstSchema(contract.input, input));
                const cursor = parsed(parseApplicationStreamCursor(await request({ operation: "stream-open", name, verb, input: validated }, signal, false, send)));
                opened = { cursor, contract };
              }
              const item = parsed(parseApplicationStreamItem(await request({ operation: "stream-next", cursor: opened.cursor }, signal, false, send)));
              signal.throwIfAborted();
              if (item.done) { finish(false); return done; }
              const value = parsed(validateAgainstSchema(opened.contract.output, item.value));
              idle = setTimeout(() => controller.abort(new Error("Application stream expired while waiting for a pull")), DEFAULT_REQUEST_TIMEOUT_MS).unref();
              return { done: false, value };
            } catch (error) {
              finish(true);
              throw error;
            }
          }

          return {
            async next() {
              if (returned) return done;
              signal.throwIfAborted();
              if (finished) return done;
              if (pull !== undefined) throw new Error("Application stream already has a pending pull");
              if (opened === undefined) {
                if (streams.size >= DEFAULT_MAX_PENDING) throw new Error("Application host connection has too many open streams");
                streams.add(stop);
                signal.addEventListener("abort", cancelIfIdle, { once: true });
              }
              clearTimeout(idle);
              pull = next();
              try { return await pull; } finally {
                pull = undefined;
                if (signal.aborted) finish(true);
              }
            },
            return() { returned = true; return stop(); },
          };
        },
      };
    },
    close: name => empty({ operation: "close", name }),
    retain: (name, owner, options = {}) => empty({ operation: "retain", name, owner }, options.signal),
    release: (name, owner, options = {}) => empty({ operation: "release", name, owner }, options.signal),
    dispose() {
      if (disposed === undefined) {
        closing = true;
        disposed = Promise.allSettled([...streams].map(stop => stop())).then(disconnect).then(() => {
          lifetime.abort(new Error("Application host connection is closed"));
        }, error => {
          closing = false;
          disposed = undefined;
          throw error;
        });
      }
      return disposed;
    },
  };
}
