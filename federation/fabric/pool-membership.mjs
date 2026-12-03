import { placementCapacity } from "./policy.mjs";
import { pairLinks } from "./pair-links.mjs";

// The primary owns the lease. An ambiguous POST may already have started a
// worker, so another provider cannot take that slot until the primary says so.
export function followReservedSlots({ layout, reserve, memoryMiB, policy, signal, discover, listeners, current, onEvent }) {
  const primary = layout[0], used = new Set(layout.map(p => p.origin));
  const slots = new Map(reserve.map(r => [r.slot, r.cpus]));
  const lifetime = new AbortController();
  const stop = AbortSignal.any([lifetime.signal, primary.member.lifetime.signal, ...(signal ? [signal] : [])]);
  stop.addEventListener("abort", () => listeners.delete(refresh), { once: true });
  const guestMiB = memoryMiB ?? Math.min(2048, primary.advert.maxGuestMemoryMiB);
  const width = layout.length + reserve.length;
  const needsLz4 = policy?.compression === "lz4" || (policy?.compression === undefined && layout.every(p => p.advert.lz4 === true));
  let id, pending, dirty;
  const emit = event => { try { onEvent?.(event); } catch {} };
  async function fill() {
    const offers = await discover(stop, used);
    const candidates = [];
    for (const offer of offers) {
      const b = offer.advert, a = primary.advert;
      if (used.has(offer.origin) || b?.api !== 1 || !Number.isSafeInteger(b.freeCores) || b.freeCores < 1 || b.kernel?.cpuHotplug !== true || b.kernel.digest !== a.kernel.digest ||
          !Array.isArray(b.roles) || !b.roles.includes("secondary") || !Array.isArray(b.trustedPeers) || !b.trustedPeers.includes(primary.origin) ||
          !a.trustedPeers.includes(offer.origin) || !Number.isSafeInteger(b.maxGuestMemoryMiB) || b.maxGuestMemoryMiB < guestMiB ||
          (needsLz4 && b.lz4 !== true) || (policy?.placement && placementCapacity(b.kernel, guestMiB, policy.placement) < width) || !Array.isArray(b.links)) continue;
      const pair = pairLinks(a.links, b.links);
      if (pair) candidates.push({ offer, rank: pair.local.kind === "tcp" ? 1 : pair.local.direct && pair.peer.direct ? 3 : 2 });
    }
    candidates.sort((a, b) => b.rank - a.rank || a.offer.origin.localeCompare(b.offer.origin));
    for (const [slot, cores] of [...slots].sort((a, b) => b[1] - a[1])) {
      for (const { offer } of candidates) {
        stop.throwIfAborted();
        if (!current(offer) || used.has(offer.origin) || offer.advert.freeCores < cores) continue;
        try {
          const result = await primary.provider.addMember(id, { slot, provider: offer.origin, signal: stop });
          stop.throwIfAborted();
          slots.delete(slot);
          used.add(offer.origin);
          emit({ type: "member-online", id, slot, provider: offer.origin, member: result });
          break;
        } catch (error) {
          stop.throwIfAborted();
          emit({ type: "member-error", id, slot, provider: offer.origin, error });
          const refused = (error.status === 409 && error.name === "Busy") ||
            (error.status === 422 && ["InsufficientMemory", "InsufficientCores"].includes(error.name)) ||
            (error.status === 412 && error.name === "KernelMismatch") || (error.status === 403 && error.name === "PeerNotTrusted") ||
            (error.status === 503 && error.name === "FabricUnavailableError" && ["cpuHotplug", "lz4", "learnedPlacement", "residencyPlacement"].includes(error.capability));
          if (error.memberActive || !refused) {
            slots.delete(slot);
            used.add(offer.origin);
            break;
          }
        }
      }
    }
  }
  function refresh() {
    if (!slots.size || stop.aborted) return;
    dirty = true;
    pending ??= Promise.resolve().then(async () => {
      while (dirty && slots.size && !stop.aborted) { dirty = false; await fill(); }
    }).catch(error => { if (!stop.aborted) emit({ type: "member-error", id, error }); })
      .finally(() => { pending = undefined; if (dirty && !stop.aborted && slots.size) refresh(); });
  }
  function close() { listeners.delete(refresh); lifetime.abort(); }
  return {
    event(event) {
      if (event.type === "accepted") id = event.id;
      if (event.type === "booted" && id && !stop.aborted) { listeners.add(refresh); refresh(); }
      if (event.type === "stop") close();
      emit(event);
    },
    close,
  };
}
