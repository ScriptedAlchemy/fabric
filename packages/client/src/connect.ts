// Client for an execution provider (scripts/fabric-serve.mjs). Importing the
// machine never runs anything on a server; connect() names the service that
// accepts work, authenticates with a bearer token and streams progress. The
// same code runs in browsers and Node.
import { parseJobEventJson, parseJobOutcomeJson, parseProviderId, readLines } from "@fabric/contract";
import type { JobEvent, JobOutcome as ContractOutcome, ProcessJob } from "@fabric/contract";
import { checkRunOptions } from "./job-options.ts";
import { FabricUnavailableError } from "./errors.ts";
import { field, isAdvert, isCapabilities, isEvent, isOutcome, isRecord, readLegacyEvents } from "./wire.ts";
import type { LegacyCapabilities, LegacyEvent, LegacyOutcome, ProviderAdvert } from "./wire.ts";

export interface JobOptions {
  cpus?: number;
  memoryMiB?: number;
  input?: string | Uint8Array;
  env?: Record<string, string>;
  cwd?: string;
  user?: string | number;
  hosts?: 1 | "auto";
  signal?: AbortSignal | undefined;
  onEvent?: (event: LegacyEvent) => void;
  cancelAndWait?: boolean;
}

export interface ProbeOptions {
  signal?: AbortSignal | undefined;
}

/** Where `run()` ran: the provider's URL and the job id it assigned. */
export interface RunProvider {
  url: string;
  id: string | undefined;
}

export interface WorkspaceProvider<Result = LegacyOutcome> {
  url: string;
  capabilities(options?: ProbeOptions): Promise<LegacyCapabilities>;
  run(command: string, args?: readonly string[], options?: JobOptions): Promise<Result>;
}

// The provider client and its consuming pool can come from separate federation bundles.
export const submissionGuard = Symbol.for("unkernel.fabric.submissionGuard");
export const admissionCapacityRefusal = Symbol.for("unkernel.fabric.admissionCapacityRefusal");

export interface ConnectOptions {
  token: string;
  providerId?: string;
  fetch?: typeof globalThis.fetch;
}

export interface ProviderRunOptions extends JobOptions {
  [submissionGuard]?: { check(): void };
}

export interface ComputeClient {
  url: string;
  capabilities(options?: ProbeOptions): Promise<LegacyCapabilities>;
  advert(options?: ProbeOptions): Promise<ProviderAdvert>;
  run(command: string, args?: readonly string[], options?: ProviderRunOptions): Promise<LegacyOutcome & { provider: RunProvider }>;
}

export interface ConnectedComputeClient extends ComputeClient {
  runJob(job: ProcessJob, options?: { signal?: AbortSignal; onEvent?: (event: JobEvent) => void }): Promise<ContractOutcome>;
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

class ProviderUnreachableError extends ComputeError {}
class StreamDisconnected extends Error {}

function protocolError(message: string, cause?: unknown) {
  return new ComputeError({ name: "ProviderProtocolError", message, cause });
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

// Browsers' ReadableStream is async-iterable in current engines; fall back to a reader.
function iterate(stream: ReadableStream<Uint8Array>): AsyncIterable<Uint8Array> {
  if (stream[Symbol.asyncIterator]) return stream;
  return { async *[Symbol.asyncIterator]() {
    const reader = stream.getReader();
    try { for (;;) { const { done, value } = await reader.read(); if (done) return; yield value; } }
    finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  } };
}

async function* responseBytes(stream: ReadableStream<Uint8Array>) {
  try { yield* iterate(stream); }
  catch (cause) { throw new StreamDisconnected("The provider response body disconnected", { cause }); }
}

/** Set providerId to use runJob() for a workspace process. run() does not require it. */
export function connect(url: string | URL, options: ConnectOptions): ConnectedComputeClient;
export function connect(url: string | URL, { token, providerId, fetch: fetcher = globalThis.fetch }: Partial<ConnectOptions> = {}): ConnectedComputeClient {
  if (typeof token !== "string" || !token) throw new TypeError("connect() needs the provider's bearer token");
  const identity = providerId === undefined ? undefined : parseProviderId(providerId);
  if (identity && !identity.ok) throw new TypeError(identity.error.message);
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
      throw new ProviderUnreachableError({ name: "ProviderUnreachable", message: `Execution provider ${base.origin} is unreachable: ${field(error, "message")}`, cause: error });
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
    async runJob(job, { signal, onEvent } = {}) {
      signal?.throwIfAborted();
      if (!identity?.ok) throw new TypeError("runJob() needs the providerId configured on connect()");
      const provider = identity.value;
      const cwd = job.where.cwd;
      const id = crypto.randomUUID();
      const path = `v1/jobs/${provider}/${id}`;
      const transport = new AbortController();
      let accepted = false;
      const cancel = () => {
        if (!accepted) transport.abort(signal?.reason);
        else void request(path, { method: "DELETE", redirect: "error", signal: AbortSignal.timeout(5000) })
          .catch(() => transport.abort(signal?.reason));
      };
      signal?.addEventListener("abort", cancel, { once: true });
      try {
        const response = await request(path, { method: "POST", redirect: "error", signal: transport.signal,
          headers: { "content-type": "application/json" }, body: JSON.stringify(job) });
        if (!response.body || response.headers.get("content-type")?.split(";")[0]?.trim() !== "application/x-ndjson") {
          await response.body?.cancel().catch(() => {});
          throw protocolError("Expected a provider job stream");
        }
        try {
          for await (const line of readLines(responseBytes(response.body))) {
            if (!accepted) signal?.throwIfAborted();
            const event = parseJobEventJson(line);
            if (event.ok) {
              const frame = event.value;
              if (frame.type === "accepted") {
                if (accepted || frame.job !== id || frame.provider !== provider) {
                  throw protocolError("Invalid provider job acceptance");
                }
                accepted = true;
              } else if (!accepted) throw protocolError("Provider sent an event before acceptance");
              if (!signal?.aborted) {
                try { onEvent?.(frame); } catch {}
              }
              continue;
            }
            const outcome = parseJobOutcomeJson(line);
            if (!outcome.ok) throw protocolError("Invalid provider job frame", outcome.error);
            const value = outcome.value;
            if (!accepted || (value.status !== "done" && value.status !== "killed") ||
                value.receipt.job !== id || value.receipt.provider.id !== provider ||
                value.receipt.kind !== "process" || value.receipt.cwd !== cwd) {
              throw protocolError("Invalid provider job outcome");
            }
            signal?.throwIfAborted();
            return value;
          }
        } catch (error) {
          if (!(error instanceof StreamDisconnected)) {
            signal?.throwIfAborted();
            if (error instanceof ComputeError) throw error;
            throw protocolError("Invalid provider stream framing", error);
          }
        }
      } catch (error) {
        signal?.throwIfAborted();
        if (!(error instanceof ProviderUnreachableError)) throw error;
      } finally {
        signal?.removeEventListener("abort", cancel);
      }
      signal?.throwIfAborted();
      return accepted
        ? { status: "lost", provider, reason: "The provider disconnected after accepting the job." }
        : { status: "unknown", provider, reason: "The provider disconnected before confirming acceptance." };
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
        for await (const event of readLegacyEvents(iterate(response.body))) {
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
