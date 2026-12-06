import { EventEmitter, once } from "node:events";
import { workspaceOwners } from "@fabric/contract";
import type { ProviderId, ProviderView } from "@fabric/contract";
import { guestMemoryOfferHeader, membershipBodyLimit, membershipWire } from "@fabric/contract/membership";
import type { ProviderAddress } from "@fabric/contract/membership";
import { membershipReply, pinnedRequest } from "@fabric/contract/membership-tls";
import type { membershipClient } from "./discovery-enrollment.ts";

type RegistryOptions = {
  client: ReturnType<typeof membershipClient>;
  selfId?: ProviderId;
};

export class ProviderRegistry {
  readonly #client: RegistryOptions["client"];
  readonly #selfId: RegistryOptions["selfId"];
  readonly #views = new Map<ProviderId, ProviderView>();
  readonly #addresses = new Map<ProviderId, ProviderAddress>();
  readonly #lastSeen = new Map<ProviderId, number>();
  readonly #events = new EventEmitter();
  #refreshing: Promise<void> | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;

  constructor({ client, selfId }: RegistryOptions) {
    this.#client = client;
    this.#selfId = selfId;
  }

  list(): readonly ProviderView[] { return [...this.#views.values()]; }

  owners() { return workspaceOwners(this.list()); }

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

  refresh(): Promise<void> {
    this.#refreshing ??= this.#refresh().finally(() => { this.#refreshing = undefined; });
    return this.#refreshing;
  }

  async #refresh() {
    let providers: readonly ProviderAddress[];
    try { providers = await this.#client.providers(); }
    catch (error) {
      if (!this.#views.size) throw error;
      for (const id of this.#views.keys()) this.#unreachable(id, "Enrollment authority unavailable");
      return;
    }
    const active = new Set(providers.map(provider => provider.id));
    for (const id of this.#views.keys()) {
      if (!active.has(id)) this.#unreachable(id, "Provider is no longer enrolled");
    }
    await Promise.all(providers.map(async address => {
      const { id } = address;
      try {
        const token = await this.#client.grant(id, "discovery");
        const response = await pinnedRequest(address, "/v1/membership/view", {
          headers: { authorization: `Bearer ${token}`, [guestMemoryOfferHeader]: "1" },
        });
        const { capabilities, offer } = await membershipReply(response, membershipWire.view, membershipBodyLimit);
        if (capabilities.id !== id) throw new Error("Provider capability identity mismatch");
        this.#addresses.set(id, address);
        this.#lastSeen.set(id, Date.now());
        this.#update(id, {
          state: "ready", capabilities, offer, seenVia: id === this.#selfId ? "self" : "seed",
        });
      } catch (error) {
        this.#unreachable(id, error instanceof Error ? error.message : "Provider unavailable");
      }
    }));
  }

  #unreachable(id: ProviderId, why: string) {
    const previous = this.#views.get(id);
    const name = previous?.state === "ready" ? previous.capabilities.name : previous?.name ?? id;
    const workspaces = previous?.state === "ready" ? previous.capabilities.workspaces : previous?.workspaces;
    this.#update(id, {
      state: "unreachable", id, name, why, lastSeen: this.#lastSeen.get(id) ?? 0,
      ...(workspaces && { workspaces }),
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
