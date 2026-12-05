// Client for an execution provider (scripts/fabric-serve.mjs). Importing the
// machine never runs anything on a server; connect() names the service that
// accepts work, authenticates with a bearer token and streams progress. The
// same code runs in browsers and Node.
import { needsNumaPlacement, placementCapability, placementCapacity } from "./policy.mjs";
import { FabricUnavailableError } from "./errors.mjs";

// The provider client and its consuming pool can come from separate federation bundles.
export const poolRdmaDefaults = Symbol.for("unkernel.fabric.poolRdmaDefaults");
export const submissionGuard = Symbol.for("unkernel.fabric.submissionGuard");
export const admissionCapacityRefusal = Symbol.for("unkernel.fabric.admissionCapacityRefusal");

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
 * run options: cpus, memoryMiB, hosts (a count or "auto"), peers, policy, input, env, cwd, user,
 * reserve (named slots included in cpus), signal, onEvent. After booted, addMember(runId,
 * { slot, provider }) brings an available trusted provider into a reserved slot. With an explicit total and any
 * { url, cpus } peer, unsized peers get one CPU and the primary gets the remainder.
 */
export function connect(url, { token, fetch: fetcher = globalThis.fetch } = {}) {
  if (typeof token !== "string" || !token) throw new TypeError("connect() needs the provider's bearer token");
  const base = new URL(url);
  if (!base.pathname.endsWith("/")) base.pathname += "/";
  const headers = { authorization: `Bearer ${token}` };

  async function request(path, init = {}, beforeSend) {
    beforeSend?.();
    let response;
    try {
      response = await fetcher(new URL(path, base), { ...init, headers: { ...headers, ...init.headers } });
    } catch (error) {
      if (init.signal?.aborted) throw init.signal.reason ?? error;
      throw new ComputeError({ name: "ProviderUnreachable", message: `Execution provider ${base.origin} is unreachable: ${error.message}`, cause: error });
    }
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      const error = failure(body.error ?? { message: `Execution provider answered ${response.status}` }, response.status);
      if (path === "v1/runs" && init.method === "POST" && !response.redirected) {
        const name = body.error?.name;
        if (response.status === 429 && name === "Busy") error[admissionCapacityRefusal] = "primary";
        if ((response.status === 409 && name === "Busy") ||
            (response.status === 422 && (name === "InsufficientCores" || name === "InsufficientMemory"))) {
          // The primary sets this outer field from its lease URL. The nested error came from the peer.
          error.refusedProvider = body.refusedProvider;
          error[admissionCapacityRefusal] = "secondary";
        }
      }
      throw error;
    }
    return response;
  }

  return {
    url: base.href,
    async capabilities({ signal } = {}) {
      return (await request("v1/capabilities", { signal })).json();
    },
    async advert({ signal } = {}) {
      return (await request("v1/advert", { signal })).json();
    },
    async addMember(runId, { slot, provider, signal } = {}) {
      if (typeof runId !== "string" || !/^[\da-f-]{36}$/i.test(runId)) throw new TypeError("Expected an accepted run ID");
      return (await request(`v1/runs/${runId}/members`, { method: "POST", signal,
        headers: { "content-type": "application/json" }, body: JSON.stringify({ slot, provider }) })).json();
    },
    async run(command, args = [], { reserve, cpus, memoryMiB, hosts, peers, policy, input, env, cwd, user, signal, cancelAndWait, onEvent = () => {}, [submissionGuard]: guard, [poolRdmaDefaults]: autoRdma } = {}) {
      const numa = needsNumaPlacement(policy, { hosts: 1 + (peers?.length ?? 0), cpus, memoryMiB });
      if (reserve !== undefined && !peers?.length) throw new TypeError("Reserved slots require explicit peers");
      let selected;
      if (peers !== undefined) {
        if (!Array.isArray(peers) || !peers.length) throw new TypeError("Select at least one peer provider");
        const count = peers.length + 1;
        if (hosts !== undefined && hosts !== count) throw new TypeError("Host count must include the primary and each selected peer");
        selected = peers.map(peer => {
          const url = new URL(typeof peer === "string" ? peer : peer?.url);
          if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.origin === base.origin) {
            throw new TypeError("Select a distinct HTTP(S) provider");
          }
          const grant = peer?.cpus;
          if (grant !== undefined && (!Number.isSafeInteger(grant) || grant < 1)) {
            throw new TypeError("Each peer CPU grant must be a positive integer");
          }
          return { provider: url.origin, ...(grant !== undefined && { cpus: grant }) };
        });
        const origins = selected.map(peer => peer.provider);
        const split = selected.some(peer => peer.cpus !== undefined);
        if (split && (!Number.isSafeInteger(cpus) || cpus <= selected.reduce((sum, peer) => sum + (peer.cpus ?? 1), 0))) {
          throw new TypeError("Peer CPU grants need an explicit total cpus with at least one CPU left for the primary");
        }
        if (new Set(origins).size !== origins.length) throw new TypeError("Select distinct peer providers");
        let advert;
        try { advert = await (await request("v1/advert", { signal: guard?.signal ?? signal })).json(); }
        finally { guard?.check(); }
        if (reserve !== undefined && advert.kernel?.cpuHotplug !== true) throw new FabricUnavailableError("cpuHotplug", "the primary cannot online reserved CPUs");
        if (numa && count + (reserve?.length ?? 0) > placementCapacity(advert.kernel, memoryMiB ?? Math.min(2048, advert.maxGuestMemoryMiB), policy.placement)) {
          throw new FabricUnavailableError(placementCapability(policy.placement), "the primary lacks the requested residency kernel width or NUMA sections");
        }
        if (advert.api !== 1 || !Array.isArray(advert.trustedPeers)) {
          throw new FabricUnavailableError("peer-selection", "the primary does not advertise explicit peer admission");
        }
        if (count > 2 && advert.memberGroups !== true) throw new FabricUnavailableError("topology", "the primary lacks group admission");
        if (split && advert.peerCpuGrants !== true) {
          throw new FabricUnavailableError("peerCpuGrants", "the primary does not support explicit peer CPU grants");
        }
        for (const origin of origins) if (!advert.trustedPeers.includes(origin)) {
          throw new ComputeError({ name: "PeerNotTrusted", message: "Primary does not trust " + origin }, 403);
        }
        hosts = count;
      }
      // A workspace queue waits for the terminal event, which follows provider cleanup.
      const transport = cancelAndWait && signal ? new AbortController() : undefined;
      let id, cancelling = false;
      const cancel = () => {
        if (!id || cancelling) return;
        cancelling = true;
        request(`v1/runs/${id}`, { method: "DELETE", signal: AbortSignal.timeout(5000) })
          .catch(() => transport.abort(signal.reason));
      };
      if (transport) signal.addEventListener("abort", cancel, { once: true });
      try {
        signal?.throwIfAborted();
        const response = await request("v1/runs", { method: "POST", signal: transport?.signal ?? signal, headers: { "content-type": "application/json" },
          body: JSON.stringify({ command, args, cpus, memoryMiB, hosts, peers: selected, reserve, policy, ...(autoRdma && { poolDefaults: true }), input: encodeInput(input), env, cwd, user }) }, guard?.check);
        for await (const event of lines(iterate(response.body))) {
          if (event.type === "heartbeat") continue;
          if (event.type === "accepted") {
            id = event.id;
            if (transport && signal.aborted) cancel();
          }
          if (event.type === "result") return { ...event.result, provider: { url: base.href, id } };
          if (event.type === "error") throw failure(event.error);
          try { onEvent(event); } catch {}
        }
      } catch (error) {
        if (signal?.aborted) throw signal.reason ?? error;
        throw error;
      } finally {
        if (transport) signal.removeEventListener("abort", cancel);
      }
      throw new ComputeError({ name: "ProviderDisconnected", message: `Execution provider closed job ${id ?? "(unaccepted)"} without a result` });
    },
  };
}
