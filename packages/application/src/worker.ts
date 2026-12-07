import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parentPort, Worker } from "node:worker_threads";
import type { JsonValue } from "@fabric/contract";
import {
  parseApplicationHostDescription, parseApplicationHostRequest, parseApplicationHostResponse,
} from "@fabric/contract/application";
import type { ApplicationHostDescription, ApplicationHostRequest } from "@fabric/contract/application";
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
  const worker = new Worker(new URL(import.meta.url.endsWith(".ts") ? "./worker-entry.ts" : "./worker-entry.js", import.meta.url), { workerData: bootstrap });
  const pending = new Map<string, { resolve: (value: JsonValue) => void; reject: (error: unknown) => void; cleanup: () => void }>();
  let failure: unknown;
  let exited = false;

  function fail(error: unknown) {
    if (failure === undefined) failure = error;
    for (const [id, waiter] of pending) {
      pending.delete(id);
      waiter.cleanup();
      waiter.reject(error);
    }
  }

  let startResolve: (description: ApplicationHostDescription) => void;
  let startReject: (error: unknown) => void;
  const ready = new Promise<ApplicationHostDescription>((resolve, reject) => { startResolve = resolve; startReject = reject; });
  const startupTimer = setTimeout(() => startReject(new DOMException("Worker application host startup timed out", "TimeoutError")), timeoutMs);
  startupTimer.unref();
  const cancelStartup = () => startReject(options.signal?.reason);
  options.signal?.addEventListener("abort", cancelStartup, { once: true });
  worker.on("message", (value: unknown) => {
    try {
      const response = parsed(parseApplicationHostResponse(value));
      messageText(response, maxBytes);
      if (response.id === "startup") {
        startResolve(parsed(parseApplicationHostDescription(responseValue(response, "startup"))));
        return;
      }
      const waiter = pending.get(response.id);
      if (waiter === undefined) return; // A cancelled call can finish later. Never replay it.
      pending.delete(response.id);
      waiter.cleanup();
      try { waiter.resolve(responseValue(response, response.id)); } catch (error) { waiter.reject(error); }
    } catch (error) {
      startReject(error);
      fail(error);
      void worker.terminate();
    }
  });
  worker.on("error", error => { startReject(error); fail(error); });
  worker.on("exit", code => {
    exited = true;
    const error = new Error(`Application worker exited (${code}); pending operations were not retried`);
    startReject(error);
    fail(error);
  });

  function exchange(message: ApplicationHostRequest, signal?: AbortSignal): Promise<JsonValue> {
    if (failure !== undefined) return Promise.reject(failure);
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (pending.size >= maxPending) return Promise.reject(new Error("Application worker has too many pending requests"));
    messageText(message, maxBytes);
    return new Promise((resolve, reject) => {
      function cancel(error: unknown) {
        const waiter = pending.get(message.id);
        if (waiter === undefined) return;
        pending.delete(message.id);
        waiter.cleanup();
        try { if (!exited) worker.postMessage({ schema: 1, id: message.id, operation: "cancel" }); } catch { /* Exit also rejects the request. */ }
        reject(error);
      }
      const timer = setTimeout(() => cancel(new DOMException("Application worker request timed out; it was not retried", "TimeoutError")), timeoutMs);
      timer.unref();
      const abort = () => cancel(signal?.reason);
      pending.set(message.id, { resolve, reject, cleanup() { clearTimeout(timer); signal?.removeEventListener("abort", abort); } });
      signal?.addEventListener("abort", abort, { once: true });
      try { worker.postMessage(message); } catch (error) { cancel(error); }
    });
  }

  try {
    const description = await ready;
    if (options.id !== undefined && description.id !== options.id) throw new Error("Application worker identity does not match the configured id");
    const host = remoteApplicationHost(description, "worker", exchange, async () => {
      if (!exited) await exchange({ schema: 1, id: randomUUID(), operation: "shutdown" });
      fail(new Error("Application worker connection is closed"));
      if (!exited) await worker.terminate();
    });
    return Object.assign(host, { async terminate() {
      fail(new Error("Application worker was explicitly terminated"));
      if (!exited) await worker.terminate();
    } });
  } catch (error) {
    fail(error);
    await worker.terminate();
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

/** Exposes a host from inside a worker. There is no network listener or untrusted bootstrap. */
export function serveWorkerApplicationHost(host: ApplicationHost, options: WorkerApplicationServerOptions = {}): { close(): Promise<void> } {
  const port = parentPort;
  if (port === null) throw new Error("A worker application host must run in a worker thread");
  const maxBytes = positiveLimit(options.maxMessageBytes, DEFAULT_MESSAGE_BYTES, "maxMessageBytes");
  const maxPending = positiveLimit(options.maxPending, DEFAULT_MAX_PENDING, "maxPending");
  const active = new Map<string, AbortController>();
  let closing: Promise<void> | undefined;

  function close() {
    if (closing === undefined) closing = (async () => {
      await host.dispose();
      for (const controller of active.values()) controller.abort(new Error("Application worker is closing"));
    })().catch(error => { closing = undefined; throw error; });
    return closing;
  }

  function send(response: ReturnType<typeof resultResponse>) {
    messageText(response, maxBytes);
    port!.postMessage(response);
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
        try { send(await dispatchApplicationRequest(host, request, controller.signal)); }
        finally { active.delete(id); }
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
