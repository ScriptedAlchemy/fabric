// The owner table of the N-member residency kernel (kw_fabric_residency): one
// u16 per 64 KiB guest region, 0 for no exclusive owner, 1 for the primary and
// 2 + i for leaf i. It is advisory. The scheduler reads it; no memory access
// depends on it.

// The primary alone publishes this table. Compare against a host-local copy
// so an unchanged hint never asks the coherent pager for write ownership.
export function regionPublisher(target) {
  const parts = Array.isArray(target) ? target : [target];
  const previous = Buffer.alloc(parts.reduce((size, part) => size + part.byteLength, 0));
  const elementBytes = parts[0].BYTES_PER_ELEMENT;
  const chunk = 4096;
  let updates = 0, writtenBytes = 0;
  return {
    publish(values) {
      const source = Buffer.from(values.buffer, values.byteOffset, values.byteLength);
      if (source.length !== previous.length || values.BYTES_PER_ELEMENT !== elementBytes) throw new RangeError("Region table geometry changed");
      let base = 0;
      for (const part of parts) {
        const limit = base + part.byteLength;
        for (let start = base; start < limit; start += chunk) {
          const end = Math.min(start + chunk, limit);
          if (updates && !source.compare(previous, start, end, start, end)) continue;
          part.set(values.subarray(start / elementBytes, end / elementBytes), (start - base) / elementBytes);
          source.copy(previous, start, start, end);
          writtenBytes += end - start;
        }
        base = limit;
      }
      updates++;
    },
    stats: () => ({ updates, writtenBytes, consideredBytes: updates * previous.length }),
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

// WebAssembly memory is sized in integral 64 KiB pages. Keep the guest's i64
// addresses and their complete extents in BigInt until they fit a JS view.
export function memory64ResidencyLayout(byteLength, { table, regions, epoch }, capacity, base) {
  if (!Number.isSafeInteger(byteLength) || byteLength <= 0 || byteLength % 65536)
    throw new RangeError("Unexpected memory64 guest size");
  const limit = BigInt(byteLength), expected = limit / 65536n;
  function extent(value, alignment, bytes) {
    if (typeof value !== "bigint" || value <= 0n || value % alignment || value + bytes > limit)
      throw new RangeError("Invalid memory64 residency address or extent");
    return { start: value, end: value + bytes };
  }
  const pointers = [extent(table, 8n, 8n), extent(regions, 8n, 8n), extent(epoch, 65536n, 4n)];
  if (capacity !== undefined) {
    if (capacity !== expected) throw new RangeError("Memory64 residency capacity differs from guest RAM");
    pointers.push(extent(base, 65536n, capacity * 2n));
  }
  pointers.sort((a, b) => a.start < b.start ? -1 : 1);
  if (pointers.some((range, i) => i && range.start < pointers[i - 1].end))
    throw new RangeError("Overlapping memory64 residency exports");
  return { table: Number(table), regions: Number(regions), epoch: Number(epoch), count: Number(expected),
    ...(capacity !== undefined && { base: Number(base) }) };
}

// The guest exports flat byte addresses. Aligned atomic fields always lie in
// a single Wasm page. The owner table can cross one or more bank boundaries.
function bankViews(banks, Vector, offset, length) {
  const parts = [], width = Vector.BYTES_PER_ELEMENT;
  for (const buffer of banks) {
    if (offset >= buffer.byteLength) {
      offset -= buffer.byteLength;
      continue;
    }
    const count = Math.min(length, (buffer.byteLength - offset) / width);
    parts.push(new Vector(buffer, offset, count));
    length -= count;
    if (!length) return parts;
    offset = 0;
  }
  throw new RangeError("Residency view exceeds guest RAM");
}

export function residencyViews(memory, exports, regions, abi) {
  const banks = Array.isArray(memory) ? memory : [memory];
  if (banks.some(b => !b.byteLength || b.byteLength % 65536)) throw new RangeError("Invalid residency memory bank size");
  const bytes = banks.reduce((size, b) => size + b.byteLength, 0);
  if (!Number.isSafeInteger(regions) || regions < 1 || regions * 65536 !== bytes)
    throw new RangeError("Unexpected guest residency region count");
  if (abi === "pair64") {
    const slots = { table: exports.kw_fabric_residency_table?.value, regions: exports.kw_fabric_residency_regions?.value,
      epoch: exports.kw_fabric_epoch?.value };
    const fields = memory64ResidencyLayout(bytes, slots);
    // The kernel release-publishes the count after allocating and setting the pointer.
    const capacity = Atomics.load(bankViews(banks, BigUint64Array, fields.regions, 1)[0], 0);
    const base = Atomics.load(bankViews(banks, BigUint64Array, fields.table, 1)[0], 0);
    const layout = memory64ResidencyLayout(bytes, slots, capacity, base);
    const table = bankViews(banks, Uint16Array, layout.base, layout.count);
    return { table: table.length === 1 ? table[0] : table, epoch: bankViews(banks, Uint32Array, layout.epoch, 1)[0] };
  }
  if (!["members32", "pair32"].includes(abi) || regions > 65536 || banks.length !== 1) throw new RangeError("Unsupported residency table");
  const Vector = abi === "members32" ? Uint16Array : Uint8Array;
  // Lowering the Wasm memory to 32 bits can leave its linker-exported addresses as i64.
  const offset = ({ value }) => typeof value === "bigint" ? Number(value) : value >>> 0;
  return { table: new Vector(banks[0], offset(exports.kw_fabric_residency), regions),
    epoch: new Uint32Array(banks[0], offset(exports.kw_fabric_epoch), 1) };
}
