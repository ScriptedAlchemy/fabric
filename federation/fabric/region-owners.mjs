// The owner table of the N-member residency kernel (kw_fabric_residency): one
// u16 per 64 KiB guest region, 0 for no exclusive owner, 1 for the primary and
// 2 + i for leaf i. It is advisory. The scheduler reads it; no memory access
// depends on it.

// The primary alone publishes this table. Compare against a host-local copy
// so an unchanged hint never asks the coherent pager for write ownership.
export function regionPublisher(target) {
  const previous = Buffer.alloc(target.byteLength);
  const chunk = 4096;
  let updates = 0, writtenBytes = 0;
  return {
    publish(values) {
      const source = Buffer.from(values.buffer, values.byteOffset, values.byteLength);
      if (source.length !== previous.length || values.BYTES_PER_ELEMENT !== target.BYTES_PER_ELEMENT) throw new RangeError("Region table geometry changed");
      for (let start = 0; start < source.length; start += chunk) {
        const end = Math.min(start + chunk, source.length);
        if (updates && !source.compare(previous, start, end, start, end)) continue;
        const first = start / target.BYTES_PER_ELEMENT;
        target.set(values.subarray(first, end / target.BYTES_PER_ELEMENT), first);
        source.copy(previous, start, start, end);
        writtenBytes += end - start;
      }
      updates++;
    },
    stats: () => ({ updates, writtenBytes, consideredBytes: updates * target.byteLength }),
  };
}

// The primary's native vote is -1 where the primary owns a region and 1 where
// its peer does. Without a group the peer is the one leaf, 2. With a group
// the directory's table names the leaf, or 0 for none.
export function combineOwners(native, group) {
  const votes = new Int8Array(native.buffer, native.byteOffset, native.length);
  const owners = new Uint16Array(votes.length);
  for (let i = 0; i < votes.length; ++i) {
    if (votes[i] < 0) owners[i] = 1;
    else if (votes[i] > 0) owners[i] = !group ? 2 : group[i] >= 2 ? group[i] : 0;
  }
  return owners;
}

// A directory table must cover the guest and name only leaves that exist. A
// leaf that owns nothing may be absent.
export function checkGroupOwners(table, regions, leaves) {
  if (!(table instanceof Uint16Array) || table.length !== regions) throw new RangeError(`Expected ${regions} region owners`);
  const last = 1 + leaves;
  for (const id of table) if (id > last) throw new RangeError(`Region owner ${id} names no leaf of ${leaves}`);
}

// Samples the group directory once per residency tick and returns the table
// to publish. One scan runs at a time: a tick that finds one pending skips. A
// table serves for `periods` ticks after its scan began; after that the
// table is neutral, so Linux places alone, until a fresh valid table arrives.
// A scan that completes after stop() or under another layout is discarded.
export function ownerSampler({ regionOwners, leaves, layout, periods = 3 }) {
  if (typeof regionOwners !== "function") throw new TypeError("The group peer lacks regionOwners()");
  const counts = { tables: 0, stale: 0, discarded: 0, skipped: 0, rejected: 0, failed: 0 };
  let ticks = 0, pending = false, stopped = false, table, published, tableTick, expired = false;
  return {
    tick(native) {
      ++ticks;
      if (pending) counts.skipped++;
      else {
        pending = true;
        const started = ticks, scanLayout = layout;
        Promise.resolve().then(regionOwners).then(result => {
          if (stopped || scanLayout !== layout) { counts.discarded++; return; }
          try { checkGroupOwners(result, native.length, leaves); }
          catch { counts.rejected++; return; }
          [table, tableTick, expired] = [result, started, false];
          counts.tables++;
        }, () => { counts[stopped || scanLayout !== layout ? "discarded" : "failed"]++; })
          .finally(() => { pending = false; });
      }
      if (table && ticks - tableTick > periods) [table, expired] = [undefined, true];
      if (!table) {
        if (expired) counts.stale++;
        published = new Uint16Array(native.length);
      } else {
        published = combineOwners(native, table);
      }
      return published;
    },
    // A new membership layout invalidates every table of the old one.
    relayout(next) {
      if (next === layout) return;
      [layout, table, published, expired] = [next, undefined, undefined, false];
    },
    stop() { stopped = true; },
    stats() {
      if (!published) return { ...counts };
      const regionsByOwner = new Array(leaves + 2).fill(0);
      for (const owner of published) regionsByOwner[owner]++;
      return { ...counts, regionsByOwner };
    },
  };
}
