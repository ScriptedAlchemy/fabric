import { pairLinks } from "./pair-links.mjs";

// The primary owns the lease. An ambiguous POST may already have started a
// worker, so another provider cannot take that slot until the primary says so.
export function followReservedSlots({ layout, reserve, memoryMiB, signal, discover, listeners, current, onEvent }) {
  const primary = layout[0], used = new Set(layout.map(p => p.origin));
  const slots = new Map(reserve.map(r => [r.slot, r.cpus]));
  const lifetime = new AbortController();
  const stop = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
  let id, pending, dirty;
  const emit = event => { try { onEvent?.(event); } catch {} };
  async function fill() {
    const offers = await discover(stop, used);
    const candidates = [];
    for (const offer of offers) {
      const b = offer.advert, a = primary.advert;
      if (used.has(offer.origin) || b?.api !== 1 || !Number.isSafeInteger(b.freeCores) || b.kernel?.cpuHotplug !== true || b.kernel.digest !== a.kernel.digest ||
          !b.roles?.includes("secondary") || !b.trustedPeers?.includes(primary.origin) || !a.trustedPeers?.includes(offer.origin) ||
          b.maxGuestMemoryMiB < (memoryMiB ?? Math.min(2048, a.maxGuestMemoryMiB)) || !Array.isArray(b.links)) continue;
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
          slots.delete(slot);
          used.add(offer.origin);
          emit({ type: "member-online", id, slot, provider: offer.origin, member: result });
          break;
        } catch (error) {
          stop.throwIfAborted();
          emit({ type: "member-error", id, slot, provider: offer.origin, error });
          if (error.memberActive || !error.status || error.status >= 500 || error.name === "MemberConflict") {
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
      if (event.type === "booted" && id) { listeners.add(refresh); refresh(); }
      if (event.type === "stop") close();
      emit(event);
    },
    close,
  };
}
