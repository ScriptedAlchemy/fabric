// Faithful separate model of packages/provider/src/file-grant-store.ts
// (FileGrantStore), with host timers omitted. The implementation calls
// setTimeout/clearTimeout in #schedule(); TLA-ts cannot execute those host APIs.
//
// MODELED BEHAVIOR: the collection and heap logic (#swap/#up/#down/#remove,
// set/delete/clear) is copied below, and the timer callback's cleanup loop is
// exposed as the explicit action cleanupNow(). Timer scheduling itself is not
// modeled; expiry timing is modeled by setNow(), and cleanup is explored as an
// explicit interleaving action at the current model clock.
//
// Bounds: keys are "a" | "b" | "c" (at most 3 grants, matching TLA-ts's
// array length bound 3). Deadlines are 1 | 2 | 3 and clock values 0..4.
// The 256-entry per-cleanup batch limit is therefore never reached; every
// expired grant is removed by one cleanupNow() action in this bound.
type Key = "a" | "b" | "c";
type Deadline = 1 | 2 | 3;
type Time = 0 | 1 | 2 | 3 | 4;

interface Value {
  readonly expiresAt: Deadline;
}

interface Entry {
  readonly key: Key;
  readonly value: Value;
  index: number;
}

let entries = new Map<Key, Entry>();
let expiry: Entry[] = [];
let now: Time = 0;

// Observers for action-local cleanup postconditions.
let cleanupOk: boolean = true;
let cleanupChecks: 0 | 1 | 2 | 3 | 4 | 5 | 6 = 0;

const swapEntries = (left: number, right: number) => {
  const a = expiry[left]!;
  const b = expiry[right]!;
  expiry[left] = b;
  expiry[right] = a;
  a.index = right;
  b.index = left;
};

const up = (start: number) => {
  let index = start;
  while (index > 0) {
    const parent = (index - 1) >>> 1;
    if (expiry[parent]!.value.expiresAt <= expiry[index]!.value.expiresAt) break;
    swapEntries(parent, index);
    index = parent;
  }
  return index;
};

const down = (start: number) => {
  let index = start;
  for (;;) {
    let child = 2 * index + 1;
    if (child >= expiry.length) return;
    if (child + 1 < expiry.length && expiry[child + 1]!.value.expiresAt < expiry[child]!.value.expiresAt) child++;
    if (expiry[index]!.value.expiresAt <= expiry[child]!.value.expiresAt) return;
    swapEntries(index, child);
    index = child;
  }
};

const removeEntry = (entry: Entry) => {
  const last = expiry.pop()!;
  entries.delete(entry.key);
  if (last === entry) return;
  expiry[entry.index] = last;
  last.index = entry.index;
  down(up(last.index));
};

export const setGrant = (key: Key, expiresAt: Deadline) => {
  const previous = entries.get(key);
  if (previous) removeEntry(previous);
  const entry: Entry = { key, value: { expiresAt }, index: expiry.length };
  entries.set(key, entry);
  expiry.push(entry);
  up(entry.index);
};

export const deleteGrant = (key: Key) => {
  const entry = entries.get(key);
  if (!entry) return;
  removeEntry(entry);
};

export const clearAll = () => {
  entries.clear();
  expiry.length = 0;
};

export const setNow = (at: Time) => {
  now = at;
};

// The timer callback body from #schedule(), with Date.now() represented by now.
export const cleanupNow = () => {
  // Snapshot for action-local checks that cleanup removes exactly the
  // entries whose deadline is <= now and leaves every unexpired entry intact.
  const beforeKeys: Key[] = [];
  const beforeDeadlines: Deadline[] = [];
  for (let i = 0; i < expiry.length; i++) {
    beforeKeys.push(expiry[i]!.key);
    beforeDeadlines.push(expiry[i]!.value.expiresAt);
  }

  for (let remaining = 256; remaining > 0; remaining--) {
    const entry = expiry[0];
    if (!entry || entry.value.expiresAt > now) break;
    removeEntry(entry);
  }

  let ok = true;
  for (let i = 0; i < beforeKeys.length; i++) {
    const key = beforeKeys[i]!;
    const deadline = beforeDeadlines[i]!;
    const present = entries.get(key);
    if (deadline <= now) {
      if (present) ok = false;
    } else {
      if (!present || present.value.expiresAt !== deadline) ok = false;
    }
  }
  cleanupOk = cleanupOk && ok;
  cleanupChecks = ((cleanupChecks + 1) as 0 | 1 | 2 | 3 | 4 | 5 | 6);
  // Keep the observer bounded; after 6 cleanups preserve the boolean result.
  // (cleanupChecks is not used by an invariant except to distinguish runs;
  // bounding it avoids an unbounded counter in the model.)
  if (cleanupChecks >= 6) cleanupChecks = 6;
};

// Map and heap contain the same entries, each heap entry is at its recorded
// index, and there are no duplicate keys in the heap.
export const mapAgreesWithHeap = () => {
  if (entries.size !== expiry.length) return false;
  for (let i = 0; i < expiry.length; i++) {
    const e = expiry[i]!;
    const inMap = entries.get(e.key);
    if (inMap !== e) return false;
    if (e.index !== i) return false;
    for (let j = 0; j < i; j++) {
      if (expiry[j]!.key === e.key) return false;
    }
  }
  return true;
};

// Parent <= child at every heap edge, so expiry[0] is an earliest deadline.
export const heapOrderAndRootEarliest = () => {
  for (let i = 1; i < expiry.length; i++) {
    const parent = (i - 1) >>> 1;
    if (expiry[parent]!.value.expiresAt > expiry[i]!.value.expiresAt) return false;
  }
  if (expiry.length > 0) {
    const root = expiry[0]!.value.expiresAt;
    let earliest = root;
    for (let i = 0; i < expiry.length; i++) {
      if (expiry[i]!.value.expiresAt < earliest) earliest = expiry[i]!.value.expiresAt;
    }
    if (root !== earliest) return false;
  }
  return true;
};

// Every grant visible by lookup has a matching map entry with the same key,
// and every map entry is in the heap (mapAgreesWithHeap). Lookup agrees with
// active entries because get() is the Map lookup itself; this check also
// verifies that iterating the map yields each live key exactly once and that
// size matches the number of live grants.
export const lookupsAgreeWithActiveEntries = () => {
  let seen = 0;
  for (const [key, entry] of entries) {
    seen++;
    if (entry.key !== key) return false;
    if (entries.get(key) !== entry) return false;
    let inHeap = false;
    for (let i = 0; i < expiry.length; i++) {
      if (expiry[i]! === entry) inHeap = true;
    }
    if (!inHeap) return false;
  }
  return seen === entries.size && entries.size === expiry.length;
};

// Every cleanup action removed exactly the expired entries at its model time.
export const cleanupRemovesOnlyExpired = () => cleanupOk;
