// Client for an execution provider (scripts/fabric-serve.mjs). Importing the
// machine never runs anything on a server; connect() names the service that
// accepts work, authenticates with a bearer token and streams progress. The
// same code runs in browsers and Node.
import { checkRunOptions } from "./job-options.ts";
import { FabricUnavailableError } from "./errors.ts";
import type { JobOptions, JobOutcome, JobReceipt, ProbeOptions, ProviderAdvert, ProviderCapabilities } from "./contract-pending.ts";
import { field, isAdvert, isCapabilities, isEvent, isOutcome, isRecord } from "./wire.ts";

// The provider client and its consuming pool can come from separate federation bundles.
export const submissionGuard = Symbol.for("unkernel.fabric.submissionGuard");
export const admissionCapacityRefusal = Symbol.for("unkernel.fabric.admissionCapacityRefusal");

export interface ConnectOptions {
  token: string;
  fetch?: typeof globalThis.fetch;
}

export interface ProviderRunOptions extends JobOptions {
  [submissionGuard]?: { check(): void };
}

export interface ComputeClient {
  url: string;
  capabilities(options?: ProbeOptions): Promise<ProviderCapabilities>;
  advert(options?: ProbeOptions): Promise<ProviderAdvert>;
  run(command: string, args?: readonly string[], options?: ProviderRunOptions): Promise<JobOutcome & { provider: JobReceipt }>;
}

interface ErrorDetails {
  name?: string;
  message?: string;
  code?: unknown;
  [field: string]: unknown;
}

export class ComputeError extends Error {
  declare code: unknown;
  declare status: number | undefined;

  constructor({ name = "ComputeError", message, code, ...detail }: ErrorDetails = {}, status?: number) {
    super(message ?? "Execution provider error");
    this.name = name;
    this.code = code;
    this.status = status;
    Object.assign(this, detail);
  }
}

function failure(error: unknown, status?: number) {
  const detail = isRecord(error) ? error : {};
  const { name, message, capability, reason } = detail;
  if (name === "FabricUnavailableError" && typeof capability === "string" && typeof reason === "string") {
    const unavailable = new FabricUnavailableError(capability, reason);
    unavailable.status = status;
    return unavailable;
  }
  return new ComputeError({ ...detail, ...(typeof name === "string" && { name }),
    ...(typeof message === "string" && { message }) }, status);
}

function encodeInput(input: JobOptions["input"]) {
  if (input === undefined || typeof input === "string") return input;
  if (!(input instanceof Uint8Array)) throw new TypeError("input must be a string or Uint8Array");
  let text = "";
  for (let i = 0; i < input.length; i += 0x8000) text += String.fromCharCode(...input.subarray(i, i + 0x8000));
  return { base64: btoa(text) };
}

async function* lines(body: AsyncIterable<Uint8Array>): AsyncGenerator<unknown> {
  const decoder = new TextDecoder();
  let buffered = "";
  for await (const chunk of body) {
    buffered += decoder.decode(chunk, { stream: true });
    let end;
    while ((end = buffered.indexOf("\n")) >= 0) {
      const line = buffered.slice(0, end).trim();
      buffered = buffered.slice(end + 1);
      if (line) yield JSON.parse(line);
    }
  }
  if (buffered.trim()) yield JSON.parse(buffered);
}

// Browsers' ReadableStream is async-iterable in current engines; fall back to a reader.
function iterate(stream: ReadableStream<Uint8Array>): AsyncIterable<Uint8Array> {
  if (stream[Symbol.asyncIterator]) return stream;
  return { async *[Symbol.asyncIterator]() {
    const reader = stream.getReader();
    try { for (;;) { const { done, value } = await reader.read(); if (done) return; yield value; } }
    finally { reader.releaseLock(); }
  } };
}

/**
 * connect(url, { token, fetch }) → { url, capabilities(), run(command, args, options) }.
 * run options: cpus, memoryMiB, input, env, cwd, user, signal, onEvent.
 */
export function connect(url: string | URL, options: ConnectOptions): ComputeClient;
export function connect(url: string | URL, { token, fetch: fetcher = globalThis.fetch }: Partial<ConnectOptions> = {}): ComputeClient {
  if (typeof token !== "string" || !token) throw new TypeError("connect() needs the provider's bearer token");
  const base = new URL(url);
  if (!base.pathname.endsWith("/")) base.pathname += "/";
  const headers = { authorization: `Bearer ${token}` };

  async function request(path: string, init: RequestInit = {}, beforeSend?: () => void) {
    beforeSend?.();
    let response;
    try {
      response = await fetcher(new URL(path, base), { ...init, headers: { ...headers, ...init.headers } });
    } catch (error) {
      if (init.signal?.aborted) throw init.signal.reason ?? error;
      throw new ComputeError({ name: "ProviderUnreachable", message: `Execution provider ${base.origin} is unreachable: ${field(error, "message")}`, cause: error });
    }
    if (!response.ok) {
      const body: unknown = await response.json().catch(() => ({}));
      const detail = field(body, "error");
      const error = failure(detail ?? { message: `Execution provider answered ${response.status}` }, response.status);
      if (path === "v1/runs" && init.method === "POST" && !response.redirected) {
        if (response.status === 429 && field(detail, "name") === "Busy") Object.assign(error, { [admissionCapacityRefusal]: "primary" });
      }
      throw error;
    }
    return response;
  }

  return {
    url: base.href,
    async capabilities({ signal } = {}) {
      const body: unknown = await (await request("v1/capabilities", { signal: signal ?? null })).json();
      if (!isCapabilities(body)) throw new ComputeError({ message: "Invalid provider capabilities" });
      return body;
    },
    async advert({ signal } = {}) {
      const body: unknown = await (await request("v1/advert", { signal: signal ?? null })).json();
      if (!isAdvert(body)) throw new ComputeError({ message: "Invalid provider advert" });
      return body;
    },
    async run(command, args = [], options = {}) {
      checkRunOptions(options);
      const { cpus, memoryMiB, input, env, cwd, user, signal, cancelAndWait, onEvent = () => {}, [submissionGuard]: guard } = options;
      // A workspace queue waits for the terminal event, which follows provider cleanup.
      const transport = cancelAndWait && signal ? new AbortController() : undefined;
      let id: string | undefined, cancelling = false;
      const cancel = () => {
        if (!id || cancelling) return;
        cancelling = true;
        request(`v1/runs/${id}`, { method: "DELETE", signal: AbortSignal.timeout(5000) })
          .catch(() => transport?.abort(signal?.reason));
      };
      if (transport) signal?.addEventListener("abort", cancel, { once: true });
      try {
        signal?.throwIfAborted();
        const response = await request("v1/runs", { method: "POST", redirect: "error", signal: transport?.signal ?? signal ?? null, headers: { "content-type": "application/json" },
          body: JSON.stringify({ command, args, cpus, memoryMiB, input: encodeInput(input), env, cwd, user }) }, guard?.check);
        if (!response.body) throw new ComputeError({ message: "Missing provider event stream" });
        for await (const event of lines(iterate(response.body))) {
          if (!isEvent(event)) throw new ComputeError({ message: "Invalid provider event" });
          if (event.type === "heartbeat") continue;
          if (event.type === "accepted") {
            if (typeof event.id !== "string") throw new ComputeError({ message: "Invalid provider job ID" });
            id = event.id;
            if (transport && signal?.aborted) cancel();
          }
          if (event.type === "result") {
            if (!isOutcome(event.result)) throw new ComputeError({ message: "Invalid provider result" });
            return { ...event.result, provider: { url: base.href, id } };
          }
          if (event.type === "error") throw failure(event.error);
          try { onEvent(event); } catch {}
        }
      } catch (error) {
        if (signal?.aborted) throw signal.reason ?? error;
        throw error;
      } finally {
        if (transport) signal?.removeEventListener("abort", cancel);
      }
      throw new ComputeError({ name: "ProviderDisconnected", message: `Execution provider closed job ${id ?? "(unaccepted)"} without a result` });
    },
  };
}
