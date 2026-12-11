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
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberSet from "effect/FiberSet";
import * as Scope from "effect/Scope";
import type { ApplicationHost } from "./types.ts";
import { ApplicationCreateNotSent, createBeforeDispatch } from "./errors.ts";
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

/** What a promise caller is rejected with. Effects carry it typed, and the promise boundary throws `cause`. */
class Rejection extends Data.TaggedError("Rejection")<{ readonly cause: unknown }> {}
const rejection = (cause: unknown) => new Rejection({ cause });

/**
 * Runs each call as a fiber that one scope owns, so releasing the session stops every call still waiting.
 * Effect's worker frame has no validated host identity, so Fabric keeps its own handshake.
 */
function supervisedRunner(closed: () => unknown) {
  const scope = Scope.makeUnsafe("sequential");
  const fork = Effect.runSync(Scope.provide(FiberSet.makeRuntime<never, unknown, Rejection>(), scope));
  let releasing: Promise<void> | undefined;
  return {
    scope,
    /** An abort rejects with the signal's reason and a release with `closed()`, never with an anonymous interrupt. */
    run<A>(effect: Effect.Effect<A, Rejection>, signal?: AbortSignal): Promise<A> {
      const fiber = fork(effect, { signal });
      return new Promise((resolve, reject) => fiber.addObserver(exit => {
        if (Exit.isSuccess(exit)) return resolve(exit.value);
        if (Cause.hasInterruptsOnly(exit.cause)) return reject(signal?.aborted ? signal.reason : closed());
        const failure = Cause.squash(exit.cause);
        reject(failure instanceof Rejection ? failure.cause : failure);
      }));
    },
    release() {
      releasing ??= Effect.runPromise(Scope.close(scope, Exit.void)).then(() => undefined);
      return releasing;
    },
  };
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
  const entry = import.meta.filename.endsWith(".ts") ? "worker-entry.ts" : "worker-entry.js";
  const worker = new Worker(resolve(import.meta.dirname, entry), { workerData: bootstrap });
  const pending = new Map<string, (reply: Effect.Effect<JsonValue, Rejection>) => void>();
  let failure: unknown;
  let exited = false;
  const started = Deferred.makeUnsafe<ApplicationHostDescription, Rejection>();
  const session = supervisedRunner(() => failure ?? new Error("Application worker connection is closed"));
  const within = (what: string) => Effect.timeoutOrElse({
    duration: timeoutMs, orElse: () => Effect.fail(rejection(new DOMException(what, "TimeoutError"))),
  });

  Effect.runSync(Scope.addFinalizer(session.scope, Effect.promise(async () => {
    if (!exited) await worker.terminate();
  })));

  function fail(error: unknown) {
    failure ??= error;
    Deferred.doneUnsafe(started, Effect.fail(rejection(error)));
    const waiting = [...pending.values()];
    pending.clear();
    for (const resume of waiting) resume(Effect.fail(rejection(error)));
  }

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
      const resume = pending.get(response.id);
      if (resume === undefined) return; // Ignore late replies to completed or cancelled calls.
      pending.delete(response.id);
      resume(Effect.try({ try: () => responseValue(response, response.id), catch: rejection }));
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
    const managed = message.operation === "create" && message.request.creation !== undefined;
    createBeforeDispatch(managed, () => {
      if (failure !== undefined) throw failure;
      signal?.throwIfAborted();
      if (pending.size >= maxPending) throw new Error("Application worker has too many pending requests");
      messageText(message, maxBytes);
    });
    let sent = false;
    const reply = Effect.callback<JsonValue, Rejection>(resume => {
      pending.set(message.id, resume);
      try { worker.postMessage(message); sent = true; } catch (error) {
        pending.delete(message.id);
        resume(Effect.fail(rejection(error)));
      }
      // A cancelled or timed-out call may still run, so ask the worker to stop it. Its late reply finds no waiter.
      return Effect.sync(() => {
        if (!pending.delete(message.id)) return;
        try { if (!exited) worker.postMessage({ schema: 1, id: message.id, operation: "cancel" }); } catch { /* Exit also rejects the request. */ }
      });
    });
    return session.run(reply.pipe(within("Application worker request timed out; it was not retried")), signal).catch(error => {
      throw managed && !sent ? new ApplicationCreateNotSent(error) : error;
    });
  }

  try {
    const description = await session.run(Deferred.await(started).pipe(within("Worker application host startup timed out")), options.signal);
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
  const session = supervisedRunner(() => new Error("Application worker is closing"));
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

  /** Answers one request. A failure becomes that request's error response, and its slot is freed however it ends. */
  const answer = (request: ApplicationHostRequest, controller: AbortController) => Effect.tryPromise({
    try: () => dispatchApplicationRequest(host, request, controller.signal),
    catch: rejection,
  }).pipe(
    Effect.catch(error => Effect.succeed(errorResponse(request.id, error.cause))),
    Effect.map(response => {
      try { send(response); }
      catch (error) {
        // A reply that exceeds the transport budget fails only its request.
        try { send(errorResponse(request.id, error)); } catch { port.close(); }
      }
    }),
    Effect.ensuring(Effect.sync(() => { active.delete(request.id); })),
  );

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
        await session.run(answer(request, controller));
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
