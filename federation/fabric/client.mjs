// Client for an execution provider (scripts/fabric-serve.mjs). Importing the
// machine never runs anything on a server; connect() names the service that
// accepts work, authenticates with a bearer token and streams progress. The
// same code runs in browsers and Node.
import { FabricUnavailableError } from "./errors.mjs";

export class ComputeError extends Error {
  constructor({ name = "ComputeError", message, code, ...detail } = {}, status) {
    super(message ?? "Execution provider error");
    this.name = name;
    this.code = code;
    this.status = status;
    Object.assign(this, detail);
  }
}

function failure(error, status) {
  if (error?.name === "FabricUnavailableError") {
    const unavailable = new FabricUnavailableError(error.capability, error.reason);
    unavailable.status = status;
    return unavailable;
  }
  return new ComputeError(error, status);
}

function encodeInput(input) {
  if (input === undefined || typeof input === "string") return input;
  if (!(input instanceof Uint8Array)) throw new TypeError("input must be a string or Uint8Array");
  let text = "";
  for (let i = 0; i < input.length; i += 0x8000) text += String.fromCharCode(...input.subarray(i, i + 0x8000));
  return { base64: btoa(text) };
}

async function* lines(body) {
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
function iterate(stream) {
  if (stream[Symbol.asyncIterator]) return stream;
  return { async *[Symbol.asyncIterator]() {
    const reader = stream.getReader();
    try { for (;;) { const { done, value } = await reader.read(); if (done) return; yield value; } }
    finally { reader.releaseLock(); }
  } };
}

/**
 * connect(url, { token, fetch }) → { url, capabilities(), run(command, args, options) }.
 * run options: cpus, memoryMiB, hosts (1, 2 or "auto", the default: one host
 * whenever the guest fits there), policy, input, env, cwd, user,
 * signal (cancels the job and releases its guest), onEvent.
 */
export function connect(url, { token, fetch: fetcher = globalThis.fetch } = {}) {
  if (typeof token !== "string" || !token) throw new TypeError("connect() needs the provider's bearer token");
  const base = new URL(url);
  if (!base.pathname.endsWith("/")) base.pathname += "/";
  const headers = { authorization: `Bearer ${token}` };

  async function request(path, init = {}) {
    let response;
    try {
      response = await fetcher(new URL(path, base), { ...init, headers: { ...headers, ...init.headers } });
    } catch (error) {
      if (init.signal?.aborted) throw init.signal.reason ?? error;
      throw new ComputeError({ name: "ProviderUnreachable", message: `Execution provider ${base.origin} is unreachable: ${error.message}`, cause: error });
    }
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      throw failure(body.error ?? { message: `Execution provider answered ${response.status}` }, response.status);
    }
    return response;
  }

  return {
    url: base.href,
    async capabilities({ signal } = {}) {
      return (await request("v1/capabilities", { signal })).json();
    },
    async run(command, args = [], { cpus, memoryMiB, hosts, policy, input, env, cwd, user, signal, onEvent = () => {} } = {}) {
      const response = await request("v1/runs", { method: "POST", signal, headers: { "content-type": "application/json" },
        body: JSON.stringify({ command, args, cpus, memoryMiB, hosts, policy, input: encodeInput(input), env, cwd, user }) });
      let id;
      try {
        for await (const event of lines(iterate(response.body))) {
          if (event.type === "heartbeat") continue;
          if (event.type === "accepted") id = event.id;
          if (event.type === "result") return { ...event.result, provider: { url: base.href, id } };
          if (event.type === "error") throw failure(event.error);
          try { onEvent(event); } catch {}
        }
      } catch (error) {
        if (signal?.aborted) throw signal.reason ?? error;
        throw error;
      }
      throw new ComputeError({ name: "ProviderDisconnected", message: `Execution provider closed job ${id ?? "(unaccepted)"} without a result` });
    },
  };
}
