import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parentPort, Worker } from "node:worker_threads";
import type { JsonValue } from "@fabric/contract";
import {
  parseApplicationHostDescription, parseApplicationHostRequest, parseApplicationHostResponse,
} from "@fabric/contract/application";
import type { ApplicationHostDescription, ApplicationHostRequest, ApplicationHostResponse } from "@fabric/contract/application";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberSet from "effect/FiberSet";
import * as Scope from "effect/Scope";
import type { ApplicationHost } from "./types.ts";
import {
  DEFAULT_MAX_PENDING, DEFAULT_MESSAGE_BYTES, DEFAULT_REQUEST_TIMEOUT_MS,
  dispatchApplicationRequest, errorResponse, messageText, parsed, positiveLimit,
  remoteApplicationHost, responseValue, resultResponse,
} from "./transport.ts";

export interface WorkerApplicationHostOptions {
  /** Trusted local module exporting createHost(data), returning an ApplicationHost. */
  readonly module: string | URL;
  readonly data?: JsonValue;
  readonly id?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly maxMessageBytes?: number;
  readonly maxPending?: number;
}

export interface WorkerApplicationHost extends ApplicationHost {
  /** Explicitly kills the owned worker when cooperative disposal cannot finish. */
  terminate(): Promise<void>;
}

type UncertainReason = "cancelled" | "timed-out" | "lost";

interface Waiter {
  readonly deferred: Deferred.Deferred<JsonValue, unknown>;
  cleanup(): void;
}

/** Effect's worker frame has no validated host identity, so Fabric keeps its own handshake. */
function supervisedRunner<A, E>() {
  const scope = Scope.makeUnsafe("sequential");
  const run = Effect.runSync(Effect.gen(function* () {
    const fibers = yield* FiberSet.make<A, E>();
    return yield* FiberSet.runtimePromise(fibers)<never>();
  }).pipe(Scope.provide(scope)));
  let releasing: Promise<void> | undefined;
  return {
    scope,
    run,
    release() {
      releasing ??= Effect.runPromise(Scope.close(scope, Exit.void)).then(() => undefined);
      return releasing;
    },
  };
}

/** Scope interruption must still reject with the caller's error, not an anonymous interrupt. */
function publish<A>(
  run: <E, X>(effect: Effect.Effect<X, E>) => Promise<X>,
  body: Effect.Effect<A, unknown>,
  terminal: () => unknown,
): Promise<A> {
  return run(Effect.uninterruptibleMask((restore) => Effect.catchCause(restore(body), (cause) => {
    if (Cause.hasFails(cause) || Cause.hasDies(cause)) return Effect.failCause(cause);
    return Effect.fail(terminal());
  })));
}

export async function createWorkerApplicationHost(options: WorkerApplicationHostOptions): Promise<WorkerApplicationHost> {
  const module = options.module instanceof URL ? options.module : /^[A-Za-z][A-Za-z0-9+.-]*:/.test(options.module)
    ? new URL(options.module) : pathToFileURL(resolve(options.module));
  if (module.protocol !== "file:") throw new TypeError("A worker host bootstrap must be a trusted local file");
  options.signal?.throwIfAborted();
  const timeoutMs = positiveLimit(options.timeoutMs, DEFAULT_REQUEST_TIMEOUT_MS, "timeoutMs");
  const maxBytes = positiveLimit(options.maxMessageBytes, DEFAULT_MESSAGE_BYTES, "maxMessageBytes");
  const maxPending = positiveLimit(options.maxPending, DEFAULT_MAX_PENDING, "maxPending");
  const bootstrap = { module: module.href, data: options.data ?? null, maxMessageBytes: maxBytes, maxPending };
  messageText(resultResponse("bootstrap", bootstrap), maxBytes);
  const session = supervisedRunner<unknown, unknown>();
  const worker = new Worker(new URL(import.meta.url.endsWith(".ts") ? "./worker-entry.ts" : "./worker-entry.js", import.meta.url), { workerData: bootstrap });
  const pending = new Map<string, Waiter>();
  let failure: unknown;
  let exited = false;
  const started = Deferred.makeUnsafe<ApplicationHostDescription, unknown>();
  const terminal = () => failure ?? new Error("Application worker connection is closed");

  Effect.runSync(Scope.addFinalizer(session.scope, Effect.promise(async () => {
    if (!exited) await worker.terminate();
  })));

  function postCancel(id: string) {
    try { if (!exited) worker.postMessage({ schema: 1, id, operation: "cancel" }); } catch { /* Exit also rejects the request. */ }
  }

  function forget(id: string, error: unknown, reason: UncertainReason) {
    const waiter = pending.get(id);
    if (waiter === undefined) return;
    pending.delete(id);
    waiter.cleanup();
    if (reason !== "lost") postCancel(id);
    Deferred.doneUnsafe(waiter.deferred, Effect.fail(error));
  }

  function fail(error: unknown) {
    if (failure === undefined) failure = error;
    Deferred.doneUnsafe(started, Effect.fail(error));
    for (const id of [...pending.keys()]) forget(id, error, "lost");
  }

  const startupTimer = setTimeout(() => {
    Deferred.doneUnsafe(started, Effect.fail(new DOMException("Worker application host startup timed out", "TimeoutError")));
  }, timeoutMs);
  startupTimer.unref();
  const cancelStartup = () => { Deferred.doneUnsafe(started, Effect.fail(options.signal?.reason)); };
  options.signal?.addEventListener("abort", cancelStartup, { once: true });
  worker.on("message", (value: unknown) => {
    try {
      const response = parsed(parseApplicationHostResponse(value));
      messageText(response, maxBytes);
      if (response.id === "startup") {
        try {
          Deferred.doneUnsafe(started, Effect.succeed(parsed(parseApplicationHostDescription(responseValue(response, "startup")))));
        } catch (error) {
          fail(error);
          void worker.terminate();
        }
        return;
      }
      const waiter = pending.get(response.id);
      if (waiter === undefined) return; // Ignore late replies to completed or cancelled calls.
      pending.delete(response.id);
      waiter.cleanup();
      try { Deferred.doneUnsafe(waiter.deferred, Effect.succeed(responseValue(response, response.id))); }
      catch (error) { Deferred.doneUnsafe(waiter.deferred, Effect.fail(error)); }
    } catch (error) {
      fail(error);
      void worker.terminate();
    }
  });
  worker.on("error", error => { fail(error); });
  worker.on("exit", code => {
    exited = true;
    fail(new Error(`Application worker exited (${code}); pending operations were not retried`));
  });

  function exchange(message: ApplicationHostRequest, signal?: AbortSignal): Promise<JsonValue> {
    if (failure !== undefined) return Promise.reject(failure);
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (pending.size >= maxPending) return Promise.reject(new Error("Application worker has too many pending requests"));
    messageText(message, maxBytes);
    const deferred = Deferred.makeUnsafe<JsonValue, unknown>();
    const timer = setTimeout(() => forget(message.id, new DOMException("Application worker request timed out; it was not retried", "TimeoutError"), "timed-out"), timeoutMs);
    timer.unref();
    const onAbort = () => forget(message.id, signal?.reason, "cancelled");
    signal?.addEventListener("abort", onAbort, { once: true });
    pending.set(message.id, { deferred, cleanup() { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); } });
    try { worker.postMessage(message); } catch (error) { forget(message.id, error, "lost"); }
    return publish(session.run, Deferred.await(deferred), terminal);
  }

  const startup = publish(session.run, Deferred.await(started), terminal);
  try {
    const description = await startup;
    if (options.id !== undefined && description.id !== options.id) throw new Error("Application worker identity does not match the configured id");
    const host = remoteApplicationHost(description, "worker", exchange, async () => {
      if (!exited) await exchange({ schema: 1, id: randomUUID(), operation: "shutdown" });
      fail(new Error("Application worker connection is closed"));
      await session.release();
    });
    return Object.assign(host, { async terminate() {
      fail(new Error("Application worker was explicitly terminated"));
      await session.release();
    } });
  } catch (error) {
    fail(error);
    await session.release();
    throw error;
  } finally {
    clearTimeout(startupTimer);
    options.signal?.removeEventListener("abort", cancelStartup);
  }
}

export interface WorkerApplicationServerOptions {
  readonly maxMessageBytes?: number;
  readonly maxPending?: number;
}

function requireParentPort() {
  const port = parentPort;
  if (port === null) throw new Error("A worker application host must run in a worker thread");
  return port;
}

/** Exposes a host from inside a worker. There is no network listener or untrusted bootstrap. */
export function serveWorkerApplicationHost(host: ApplicationHost, options: WorkerApplicationServerOptions = {}): { close(): Promise<void> } {
  const port = requireParentPort();
  const maxBytes = positiveLimit(options.maxMessageBytes, DEFAULT_MESSAGE_BYTES, "maxMessageBytes");
  const maxPending = positiveLimit(options.maxPending, DEFAULT_MAX_PENDING, "maxPending");
  const session = supervisedRunner<void, unknown>();
  const active = new Map<string, AbortController>();
  let closing: Promise<void> | undefined;

  function close() {
    if (closing === undefined) closing = (async () => {
      await host.dispose();
      for (const controller of active.values()) controller.abort(new Error("Application worker is closing"));
      await session.release();
    })().catch(error => { closing = undefined; throw error; });
    return closing;
  }

  function send(response: ApplicationHostResponse) {
    messageText(response, maxBytes);
    port.postMessage(response);
  }

  function runRequest(request: ApplicationHostRequest, controller: AbortController) {
    return Effect.ensuring(Effect.gen(function* () {
      const exit = yield* Effect.exit(Effect.tryPromise({
        try: () => dispatchApplicationRequest(host, request, controller.signal),
        catch: (cause) => cause,
      }));
      const response = Exit.isSuccess(exit) ? exit.value : errorResponse(request.id, Cause.squash(exit.cause));
      try { send(response); } catch { port.close(); }
    }), Effect.sync(() => { active.delete(request.id); }));
  }

  port.on("message", (value: unknown) => {
    void (async () => {
      let id = "invalid";
      try {
        const request = parsed(parseApplicationHostRequest(value));
        id = request.id;
        messageText(request, maxBytes);
        if (request.operation === "cancel") {
          active.get(id)?.abort(new Error("Application observer cancelled the request"));
          return; // A cancel acknowledgement must never satisfy the original request.
        }
        if (request.operation === "shutdown") {
          await close();
          send(resultResponse(id, null));
          port.close();
          return;
        }
        if (closing !== undefined) throw new Error("Application worker is closing");
        if (active.has(id)) throw new Error("Duplicate application request id");
        if (active.size >= maxPending) throw new Error("Application worker has too many pending requests");
        const controller = new AbortController();
        active.set(id, controller);
        await session.run(runRequest(request, controller));
      } catch (error) {
        try { send(errorResponse(id, error)); } catch { port.close(); }
      }
    })();
  });
  port.once("close", () => { void close().catch(() => undefined); });
  const description = parsed(parseApplicationHostDescription({ id: host.id, kind: host.kind, resources: [...host.resources] }));
  send(resultResponse("startup", description));
  return { async close() { try { await close(); } finally { port.close(); } } };
}
