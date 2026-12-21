// Modeled (not imported) model of ExportFileLocks.lock/query/releaseFileHandle record table
// in packages/provider/src/file-locks.ts (lines 32-98), local (non-native) branch.
// It mirrors lock-record splitting, first-match query, unlock and releaseFileHandle filtering.
// Claims are modeled separately in locks-claims.tla.ts; the two maps are independent except
// releaseFileHandle invokes both with the same owner/handle.
type Owner = "a" | "b";
type Handle = "h1" | "h2";
type ProcId = 1;
type Start = 0 | 1;
type Length = 0 | 1;
type LockType = 0 | 1;

interface Record {
  handle: Handle;
  start: number;
  end: number;
  type: LockType;
  owner: Owner;
  procId: ProcId;
}

// Finite sentinel for Infinity: every real request ends at <= 2+1-1 = 2, and splitting can
// only create a new start above a request end by one (at most 3), so 10 is beyond all real ends.
const INF = 10;

let records: Record[] = [];

function sameOwner(record: Record, owner: Owner, procId: ProcId): boolean {
  return record.owner === owner && record.procId === procId;
}

function overlapsStartEnd(record: Record, start: number, end: number): boolean {
  return record.start <= end && start <= record.end;
}

function endOf(start: number, length: Length): number {
  return length === 0 ? INF : start + length - 1;
}

function sameRecord(a: Record, b: Record): boolean {
  return a.handle === b.handle && a.start === b.start && a.end === b.end &&
    a.type === b.type && a.owner === b.owner && a.procId === b.procId;
}

function requireRecordsEqual(actual: Record[], expected: Record[], tag: string): void {
  if (actual.length !== expected.length) throw new Error(`${tag}: record count`);
  for (let i = 0; i < actual.length; i++) {
    const a = actual[i];
    const e = expected[i];
    if (a === undefined || e === undefined || !sameRecord(a, e)) throw new Error(`${tag}: record ${i}`);
  }
}

// Independent transition spec for lock/unlock:
//  - records of another (owner,procId) or outside the request range are preserved in order;
//  - overlapping records of the same (owner,procId) are trimmed to at most [start-1] and [end+1]
//    with their original handle/type/owner/procId;
//  - type 2 (unlock) adds nothing; type 0/1 appends exactly the requested record.
function checkLockTransition(before: Record[], after: Record[], owner: Owner, handle: Handle,
  type: 0 | 1 | 2, start: number, end: number, procId: ProcId): void {
  const expected: Record[] = [];
  for (const record of before) {
    if (!sameOwner(record, owner, procId) || !overlapsStartEnd(record, start, end)) {
      expected.push(record);
      continue;
    }
    if (record.start < start) {
      expected.push({ handle: record.handle, start: record.start, end: start - 1,
        type: record.type, owner: record.owner, procId: record.procId });
    }
    if (record.end > end) {
      expected.push({ handle: record.handle, start: end + 1, end: record.end,
        type: record.type, owner: record.owner, procId: record.procId });
    }
  }
  if (type !== 2) {
    expected.push({ handle, start, end, type, owner, procId });
  }
  requireRecordsEqual(after, expected, type === 2 ? "unlock" : "lock");
}

function checkCloseTransition(before: Record[], after: Record[], owner: Owner, handle: Handle): void {
  const expected: Record[] = [];
  for (const record of before) {
    if (record.owner !== owner || record.handle !== handle) expected.push(record);
  }
  requireRecordsEqual(after, expected, "close");
}

export const lock = (owner: Owner, handle: Handle, type: 0 | 1 | 2,
  start: Start, length: Length, procId: ProcId) => {
  const end = endOf(start, length);
  let conflict = false;
  for (const record of records) {
    if (type !== 2 && !sameOwner(record, owner, procId) &&
      overlapsStartEnd(record, start, end) && (record.type === 1 || type === 1)) conflict = true;
  }
  if (conflict) return;
  const before = records;
  const next: Record[] = [];
  for (const record of records) {
    if (!sameOwner(record, owner, procId) || !overlapsStartEnd(record, start, end)) {
      next.push(record);
      continue;
    }
    if (record.start < start) {
      next.push({ handle: record.handle, start: record.start, end: start - 1,
        type: record.type, owner: record.owner, procId: record.procId });
    }
    if (record.end > end) {
      next.push({ handle: record.handle, start: end + 1, end: record.end,
        type: record.type, owner: record.owner, procId: record.procId });
    }
  }
  if (type !== 2) {
    next.push({ handle, start, end, type, owner, procId });
  }
  checkLockTransition(before, next, owner, handle, type, start, end, procId);
  records = next;
};

export const close = (owner: Owner, handle: Handle) => {
  const before = records;
  const next: Record[] = [];
  for (const record of records) {
    if (record.owner !== owner || record.handle !== handle) next.push(record);
  }
  checkCloseTransition(before, next, owner, handle);
  records = next;
};

interface LockQuery {
  type: 0 | 1;
  start: Start;
  length: Length;
  procId: ProcId;
}

interface QueryResult {
  type: 0 | 1 | 2;
  start: number;
  length: number;
  procId: number;
  clientId: "" | Owner;
}

function query(owner: Owner, request: LockQuery): QueryResult {
  const end = endOf(request.start, request.length);
  for (const record of records) {
    if (!sameOwner(record, owner, request.procId) && overlapsStartEnd(record, request.start, end) &&
      (record.type === 1 || request.type === 1)) {
      return {
        type: record.type,
        start: record.start,
        length: record.end === INF ? 0 : record.end - record.start + 1,
        procId: record.procId,
        clientId: record.owner,
      };
    }
  }
  return { type: 2, start: request.start, length: request.length, procId: request.procId, clientId: "" };
}

// Every reachable record state must have no overlapping conflicting locks between different
// (owner, procId) identities, and no overlapping records of one identity either.
export const noConflictingLocks = () => {
  let ok = true;
  for (let i = 0; i < records.length; i++) {
    const a = records[i];
    if (a === undefined) { ok = false; continue; }
    for (let j = i + 1; j < records.length; j++) {
      const b = records[j];
      if (b === undefined) { ok = false; continue; }
      if (!(a.start <= b.end && b.start <= a.end)) continue;
      if (sameOwner(a, b.owner, b.procId)) {
        // Same owner/procId records should have been merged/split and never overlap.
        ok = false;
      } else if (a.type === 1 || b.type === 1) {
        ok = false;
      }
    }
  }
  return ok;
};

export const wellFormed = () => {
  let ok = true;
  for (const record of records) {
    if (record.type !== 0 && record.type !== 1) ok = false;
    if (record.start > record.end) ok = false;
    if (record.end !== INF && record.end > 3) ok = false;
    if (record.end !== INF && record.end < -1) ok = false;
    if (record.owner !== "a" && record.owner !== "b") ok = false;
    if (record.handle !== "h1" && record.handle !== "h2") ok = false;
    if (record.procId !== 1 && record.procId !== 2) ok = false;
  }
  return ok;
};

// Quantifies every query request over the finite domain and checks that query() reports
// exactly the first actual conflicting record, or the unlocked fallback when none exists.
export const queryMatches = () => {
  let ok = true;
  const owners: Owner[] = ["a", "b"];
  const types: (0 | 1)[] = [0, 1];
  const starts: Start[] = [0, 1];
  const lengths: Length[] = [0, 1];
  const procIds: ProcId[] = [1];
  for (const owner of owners) {
    for (const type of types) {
      for (const start of starts) {
        for (const length of lengths) {
          for (const procId of procIds) {
            const req: LockQuery = { type, start, length, procId };
            const got = query(owner, req);
            const end = length === 0 ? INF : start + length - 1;
            let expected: QueryResult = { type: 2, start, length, procId, clientId: "" };
            let found = false;
            for (const record of records) {
              if (!found && !sameOwner(record, owner, procId) && record.start <= end && start <= record.end &&
                (record.type === 1 || type === 1)) {
                expected = {
                  type: record.type,
                  start: record.start,
                  length: record.end === INF ? 0 : record.end - record.start + 1,
                  procId: record.procId,
                  clientId: record.owner,
                };
                found = true;
              }
            }
            if (got.type !== expected.type || got.start !== expected.start ||
              got.length !== expected.length || got.procId !== expected.procId ||
              got.clientId !== expected.clientId) ok = false;
            // A reported conflict must actually overlap and conflict with the request.
            if (got.type !== 2) {
              let real = false;
              for (const record of records) {
                if (record.owner === got.clientId && record.procId === got.procId &&
                  record.start === got.start && record.type === got.type &&
                  record.start <= end && start <= record.end &&
                  (record.type === 1 || type === 1) &&
                  !(record.owner === owner && record.procId === procId)) real = true;
              }
              if (!real) ok = false;
            }
          }
        }
      }
    }
  }
  return ok;
};

/** @actionConstraint */
export const recordsBound = (prev: { records: Record[] }) => records.length <= 3;
