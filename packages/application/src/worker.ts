import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parentPort, Worker } from "node:worker_threads";
import type { JsonValue } from "@fabric/contract";
import type { ApplicationHost } from "./types.ts";
import { connectApplicationMessages, serveApplicationMessages } from "./messages.ts";
import type { ApplicationMessageClientOptions, ApplicationMessageHost, ApplicationMessageLimits } from "./messages.ts";
import { DEFAULT_REQUEST_TIMEOUT_MS, messageLimits, messageText, positiveLimit, resultResponse } from "./transport.ts";

export interface WorkerApplicationHostOptions extends ApplicationMessageClientOptions {
  /** Trusted local module exporting createHost(data), returning an ApplicationHost. */
  readonly module: string | URL;
  readonly data?: JsonValue;
}

export type WorkerApplicationHost = ApplicationMessageHost;
export type WorkerApplicationServerOptions = ApplicationMessageLimits;

export async function createWorkerApplicationHost(options: WorkerApplicationHostOptions): Promise<WorkerApplicationHost> {
  const module = options.module instanceof URL ? options.module : /^[A-Za-z][A-Za-z0-9+.-]*:/.test(options.module)
    ? new URL(options.module) : pathToFileURL(resolve(options.module));
  if (module.protocol !== "file:") throw new TypeError("A worker host bootstrap must be a trusted local file");
  options.signal?.throwIfAborted();
  const timeoutMs = positiveLimit(options.timeoutMs, DEFAULT_REQUEST_TIMEOUT_MS, "timeoutMs");
  const { maxBytes, maxPending } = messageLimits(options);
  const bootstrap = { module: module.href, data: options.data ?? null, maxMessageBytes: maxBytes, maxPending };
  messageText(resultResponse("bootstrap", bootstrap), maxBytes);
  const entry = import.meta.filename.endsWith(".ts") ? "worker-entry.ts" : "worker-entry.js";
  const worker = new Worker(resolve(import.meta.dirname, entry), { workerData: bootstrap });
  return connectApplicationMessages({
    send: message => worker.postMessage(message),
    onMessage: receive => worker.on("message", receive),
    onExit(receive) {
      let failure: Error | undefined;
      worker.on("error", error => { failure = error; });
      worker.on("exit", code => receive(failure ?? new Error(`Application worker exited (${code}); pending operations were not retried`)));
    },
    terminate: () => worker.terminate(),
  }, "worker", { ...options, timeoutMs });
}

/** Exposes a host from inside a worker. There is no network listener or untrusted bootstrap. */
export function serveWorkerApplicationHost(host: ApplicationHost, options: WorkerApplicationServerOptions = {}) {
  const port = parentPort;
  if (port === null) throw new Error("A worker application host must run in a worker thread");
  return serveApplicationMessages(host, {
    send: message => port.postMessage(message),
    onMessage: receive => port.on("message", receive),
    onClose: receive => port.once("close", receive),
    close: () => port.close(),
  }, options);
}
