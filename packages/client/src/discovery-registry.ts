import { EventEmitter, once } from "node:events";
import { workspaceOwners } from "@fabric/contract";
import type { ProviderId, ProviderView } from "@fabric/contract";
import { hostMemoryHeader, membershipBodyLimit, membershipWire, parseHostMemory } from "@fabric/contract/membership";
import type { EnrolledProvider, ProviderAddress } from "@fabric/contract/membership";
import type { LinkInterface } from "@fabric/contract/transports";
import { membershipReply, pinnedRequest } from "@fabric/contract/membership-tls";
import type { membershipClient } from "./discovery-enrollment.ts";

type RegistryOptions = {
  client: ReturnType<typeof membershipClient>;
  onAddress?: (address: ProviderAddress) => void;
  localLinks?: readonly LinkInterface[];
};

/** The ID and name a view carries, whether or not its provider answered. */
export function providerIdentity(view: ProviderView): { id: ProviderId; name: string } {
  return view.state === "ready" ? { id: view.capabilities.id, name: view.capabilities.name } : { id: view.id, name: view.name };
}

export function requestTimedOut(error: unknown) {
  return error instanceof Error && (error.name === "TimeoutError" ||
    error.cause instanceof Error && error.cause.name === "TimeoutError");
}

export class ProviderRegistry {
  readonly #timedOut = new Set<ProviderId>();
  readonly #client: RegistryOptions["client"];
  readonly #onAddress: RegistryOptions["onAddress"];
  readonly #localLinks: RegistryOptions["localLinks"];
  readonly #views = new Map<ProviderId, ProviderView>();
  readonly #addresses = new Map<ProviderId, ProviderAddress>();
  readonly #routes = new Map<ProviderId, { origin: string; responseMs: number; mbps: number | null }>();
  readonly #lastSeen = new Map<ProviderId, number>();
  /** The name each provider enrolled under, so an unreachable provider still has one. */
  readonly #enrolledNames = new Map<ProviderId, string>();
  readonly #events = new EventEmitter();
  readonly #refreshing = new Map<"all" | "reachable", Promise<void>>();
  readonly #probing = new Map<ProviderId, Promise<void>>();
  readonly #members = new Map<ProviderId, symbol>();
  #membershipRequest = 0;
  #membershipApplied = 0;
  #timer: ReturnType<typeof setInterval> | undefined;

  constructor({ client, onAddress, localLinks }: RegistryOptions) {
    this.#client = client;
    this.#onAddress = onAddress;
    this.#localLinks = localLinks;
  }

  list(): readonly ProviderView[] { return [...this.#views.values()]; }

  get discoveryTimedOut() { return this.#timedOut.size > 0; }

  owners() { return workspaceOwners(this.list()); }

  route(id: ProviderId) {
    return this.#views.get(id)?.state === "ready" ? this.#routes.get(id) : undefined;
  }

  target(id: ProviderId) {
    return this.#views.get(id)?.state === "ready" ? this.#addresses.get(id) : undefined;
  }

  watch(signal?: AbortSignal): AsyncIterable<ProviderView> {
    return { [Symbol.asyncIterator]: () => {
      const stop = new AbortController();
      const changes = this.#watch(signal ? AbortSignal.any([signal, stop.signal]) : stop.signal);
      return {
        next: () => changes.next(),
        return() {
          stop.abort();
          return changes.return(undefined);
        },
      };
    } };
  }

  async *#watch(signal: AbortSignal): AsyncGenerator<ProviderView> {
    const seen = new Map<ProviderId, ProviderView>();
    while (!signal.aborted) {
      const next = [...this.#views].find(([id, view]) => seen.get(id) !== view);
      if (next) {
        seen.set(next[0], next[1]);
        yield next[1];
      } else {
        try { await once(this.#events, "view", { signal }); }
        catch (error) { if (!signal.aborted) throw error; }
      }
    }
  }

  /**
   * Probes every enrolled provider. With `waitForUnreachable: false` it returns once the members that answered
   * last time have answered again: a member already marked unreachable is still probed, and its view changes
   * when that probe lands, but a host that takes seconds to fail does not hold up the others' offers.
   */
  refresh({ waitForUnreachable = true }: { waitForUnreachable?: boolean } = {}): Promise<void> {
    const mode = waitForUnreachable ? "all" : "reachable";
    let refreshing = this.#refreshing.get(mode);
    if (!refreshing) {
      refreshing = this.#refresh(waitForUnreachable).finally(() => { this.#refreshing.delete(mode); });
      this.#refreshing.set(mode, refreshing);
    }
    return refreshing;
  }

  async #refresh(waitForUnreachable: boolean) {
    const request = ++this.#membershipRequest;
    let providers: readonly EnrolledProvider[];
    try { providers = await this.#client.providers(); }
    catch (error) {
      if (request < this.#membershipApplied) return;
      this.#membershipApplied = request;
      if (!this.#views.size) throw error;
      for (const id of this.#views.keys()) this.#unreachable(id, "Enrollment authority unavailable");
      return;
    }
    if (request < this.#membershipApplied) return;
    this.#membershipApplied = request;
    const active = new Set(providers.map(provider => provider.id));
    for (const id of this.#members.keys()) {
      if (active.has(id)) continue;
      this.#members.delete(id);
      this.#probing.delete(id);
      this.#addresses.delete(id);
      this.#routes.delete(id);
      this.#unreachable(id, "Provider is no longer enrolled", false);
    }
    for (const id of active) if (!this.#members.has(id)) this.#members.set(id, Symbol());
    for (const { id, name } of providers) this.#enrolledNames.set(id, name);
    await Promise.all(providers.flatMap(({ name: _name, ...address }) => {
      this.#onAddress?.(address);
      const waited = waitForUnreachable || this.#views.get(address.id)?.state !== "unreachable";
      const probe = this.#probe(address);
      return waited ? [probe] : [];
    }));
  }

  /** One probe per provider at a time, so an unanswered one is joined, not repeated, by the next refresh. */
  #probe(address: ProviderAddress) {
    const { id } = address;
    let probing = this.#probing.get(id);
    if (!probing) {
      probing = this.#view(address, this.#members.get(id)!).finally(() => {
        if (this.#probing.get(id) === probing) this.#probing.delete(id);
      });
      this.#probing.set(id, probing);
    }
    return probing;
  }

  async #view(address: ProviderAddress, member: symbol) {
    const { id } = address;
    try {
      const token = await this.#client.grant(id, "discovery");
      const started = performance.now();
      const response = await pinnedRequest(address, "/v1/membership/view", {
        localLinks: this.#localLinks,
        headers: { authorization: `Bearer ${token}` },
      });
      const responseMs = performance.now() - started;
      const { remoteAddress, remotePort } = response.socket;
      const { capabilities, offer } = await membershipReply(response, membershipWire.view, membershipBodyLimit);
      if (capabilities.id !== id) throw new Error("Provider capability identity mismatch");
      if (this.#members.get(id) !== member) return;
      this.#timedOut.delete(id);
      const link = address.links?.find(link => {
        const url = new URL(link.url);
        return url.hostname === remoteAddress && Number(url.port || 443) === remotePort;
      });
      this.#routes.set(id, { origin: link?.url ?? address.url, responseMs, mbps: link?.mbps ?? null });
      this.#addresses.set(id, address);
      this.#lastSeen.set(id, Date.now());
      this.#update(id, { state: "ready", capabilities, offer: { ...offer, ...parseHostMemory(response.headers[hostMemoryHeader]) } });
    } catch (error) {
      if (this.#members.get(id) !== member) return;
      this.#unreachable(id, error instanceof Error ? error.message : "Provider unavailable", true, requestTimedOut(error));
    }
  }

  #unreachable(id: ProviderId, why: string, retainWorkspaces = true, timedOut = false) {
    if (timedOut) this.#timedOut.add(id);
    else this.#timedOut.delete(id);
    const previous = this.#views.get(id);
    const name = previous?.state === "ready" ? previous.capabilities.name : this.#enrolledNames.get(id) ?? id;
    const workspaces = previous?.state === "ready" ? previous.capabilities.workspaces : previous?.workspaces;
    this.#update(id, {
      state: "unreachable", id, name, why, lastSeen: this.#lastSeen.get(id) ?? 0,
      ...(retainWorkspaces && workspaces && { workspaces }),
    });
  }

  #update(id: ProviderId, view: ProviderView) {
    const previous = this.#views.get(id);
    if (JSON.stringify(previous) !== JSON.stringify(view)) {
      this.#views.set(id, view);
      this.#events.emit("view");
    }
  }

  start(intervalMs = 2_000) {
    this.#timer ??= setInterval(() => void this.refresh().catch(() => {}), intervalMs);
    return this;
  }

  stop() {
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  [Symbol.asyncDispose]() {
    this.stop();
    return Promise.resolve();
  }
}
