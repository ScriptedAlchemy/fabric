// Modeled (not imported) model of ExportFileLocks.claimMapping and the claim part of
// releaseFileHandle in packages/provider/src/file-locks.ts (lines 40-55, 88-93).
// Handles are the four open-file holders a1,a2,b1,b2 (owner a/b, handle h1/h2).
// A file's claim table has at most one active mapping claim (mount, cache, holders).
type Owner = "a" | "b";
type Handle = "h1" | "h2";
type Holder = "a1" | "a2" | "b1" | "b2";
type Mount = "m1" | "m2";
type Cache = 1 | 2;

interface Last {
  kind: "claim" | "release";
  holder: Holder;
  mount: Mount;
  cache: Cache;
  status: "ok" | "blocked" | "none";
}

let active = false;
let mount: Mount = "m1";
let cache: Cache = 1;
let holders: Holder[] = [];
let last: Last = { kind: "claim", holder: "a1", mount: "m1", cache: 1, status: "none" };

function holderOf(owner: Owner, handle: Handle): Holder {
  if (owner === "a" && handle === "h1") return "a1";
  if (owner === "a" && handle === "h2") return "a2";
  if (owner === "b" && handle === "h1") return "b1";
  return "b2";
}

function containsHolder(list: Holder[], holder: Holder): boolean {
  for (const item of list) if (item === holder) return true;
  return false;
}

export const claim = (holder: Holder, nextMount: Mount, nextCache: Cache) => {
  if (active && (mount !== nextMount || cache !== nextCache)) {
    last = { kind: "claim", holder, mount: nextMount, cache: nextCache, status: "blocked" };
    return;
  }
  if (active) {
    if (!containsHolder(holders, holder)) {
      const next: Holder[] = [];
      for (const item of holders) next.push(item);
      next.push(holder);
      holders = next;
    }
  } else {
    active = true;
    mount = nextMount;
    cache = nextCache;
    holders = [holder];
  }
  last = { kind: "claim", holder, mount: nextMount, cache: nextCache, status: "ok" };
};

export const releaseFileHandle = (owner: Owner, handle: Handle) => {
  const holder = holderOf(owner, handle);
  if (active && containsHolder(holders, holder)) {
    const next: Holder[] = [];
    for (const item of holders) if (item !== holder) next.push(item);
    holders = next;
    if (holders.length === 0) {
      active = false;
      mount = "m1";
      cache = 1;
      holders = [];
    }
  }
  last = { kind: "release", holder, mount, cache, status: "none" };
};

/** @always */
export const transitionsMatch = (before: {
  active: boolean;
  mount: Mount;
  cache: Cache;
  holders: Holder[];
}) => {
  if (last.kind === "claim") {
    if (before.active && (before.mount !== last.mount || before.cache !== last.cache)) {
      // Blocked claim: state must be unchanged and status blocked.
      if (last.status !== "blocked") return false;
      if (active !== before.active || mount !== before.mount || cache !== before.cache) return false;
      if (holders.length !== before.holders.length) return false;
      for (const item of before.holders) {
        if (!containsHolder(holders, item)) return false;
      }
      return true;
    }
    if (last.status !== "ok") return false;
    if (!active || mount !== last.mount || cache !== last.cache) return false;
    if (!containsHolder(holders, last.holder)) return false;
    // All prior holders remain, and no other holder was added.
    let expectedCount = before.active ? before.holders.length : 0;
    if (!before.active) expectedCount = 1;
    else if (!containsHolder(before.holders, last.holder)) expectedCount = before.holders.length + 1;
    if (holders.length !== expectedCount) return false;
    if (before.active) {
      for (const item of before.holders) if (!containsHolder(holders, item)) return false;
    }
    return true;
  }
  // releaseFileHandle(owner,handle)
  if (last.status !== "none") return false;
  if (!before.active || !containsHolder(before.holders, last.holder)) {
    // No matching active holder: state unchanged.
    if (active !== before.active) return false;
    if (active) {
      if (mount !== before.mount || cache !== before.cache) return false;
      if (holders.length !== before.holders.length) return false;
      for (const item of before.holders) if (!containsHolder(holders, item)) return false;
    }
    return true;
  }
  const remaining = before.holders.length - 1;
  if (remaining === 0) {
    return !active && holders.length === 0;
  }
  if (!active || mount !== before.mount || cache !== before.cache) return false;
  if (holders.length !== remaining) return false;
  if (containsHolder(holders, last.holder)) return false;
  for (const item of before.holders) {
    if (item !== last.holder && !containsHolder(holders, item)) return false;
  }
  return true;
};

export const claimWellFormed = () => {
  if (!active) return holders.length === 0;
  if (holders.length === 0) return false;
  if (mount !== "m1" && mount !== "m2") return false;
  if (cache !== 1 && cache !== 2) return false;
  for (let i = 0; i < holders.length; i++) {
    const a = holders[i];
    if (a === undefined) return false;
    for (let j = i + 1; j < holders.length; j++) {
      const b = holders[j];
      if (b !== undefined && a === b) return false;
    }
  }
  return holders.length <= 4;
};
