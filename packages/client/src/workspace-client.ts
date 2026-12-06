// Typed workspace process submissions. The enrolled client supplies a transport
// bound to the provider's TLS identity and a current workspace grant.
import { parseJobEventJson, parseJobOutcomeJson, parseProviderId, readLines } from "@fabric/contract";
import type { JobEvent, JobOutcome, ProcessJob } from "@fabric/contract";
import { field, isRecord } from "@fabric/contract/wire";

export interface WorkspaceClientOptions {
  token: string;
  providerId: string;
  fetch?: typeof globalThis.fetch;
}

export interface WorkspaceClient {
  url: string;
  runJob(job: ProcessJob, options?: { signal?: AbortSignal; onEvent?: (event: JobEvent) => void }): Promise<JobOutcome>;
}

interface ErrorDetails {
  name?: string;
  message?: string;
  code?: unknown;
  [field: string]: unknown;
}

export class WorkspaceClientError extends Error {
  declare code: unknown;
  declare status: number | undefined;

  constructor({ name = "WorkspaceClientError", message, code, ...detail }: ErrorDetails = {}, status?: number) {
    super(message ?? "Execution provider error");
    this.name = name;
    this.code = code;
    this.status = status;
    Object.assign(this, detail);
  }
}

class ProviderUnreachableError extends WorkspaceClientError {}
class StreamDisconnected extends Error {}

function protocolError(message: string, cause?: unknown) {
  return new WorkspaceClientError({ name: "ProviderProtocolError", message, cause });
}

function failure(error: unknown, status?: number) {
  const detail = isRecord(error) ? error : {};
  const { name, message } = detail;
  return new WorkspaceClientError({ ...detail, ...(typeof name === "string" && { name }),
    ...(typeof message === "string" && { message }) }, status);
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

/** Submit typed process jobs to one identified workspace provider. */
export function createWorkspaceClient(url: string | URL, options: WorkspaceClientOptions): WorkspaceClient;
export function createWorkspaceClient(url: string | URL,
  { token, providerId, fetch: fetcher = globalThis.fetch }: Partial<WorkspaceClientOptions> = {}): WorkspaceClient {
  if (typeof token !== "string" || !token) throw new TypeError("createWorkspaceClient() needs a workspace grant");
  const identity = parseProviderId(providerId);
  if (!identity.ok) throw new TypeError(identity.error.message);
  const provider = identity.value;
  const base = new URL(url);
  if (!base.pathname.endsWith("/")) base.pathname += "/";
  const headers = { authorization: `Bearer ${token}` };

  async function request(path: string, init: RequestInit = {}) {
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
      throw error;
    }
    return response;
  }

  return {
    url: base.href,
    async runJob(job, { signal, onEvent } = {}) {
      signal?.throwIfAborted();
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
            if (error instanceof WorkspaceClientError) throw error;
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
  };
}
