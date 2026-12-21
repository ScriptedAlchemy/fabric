// SEPARATE MODEL of MembershipLeases.bind() (packages/peer/src/lease.ts lines
// 114-145), MembershipLeases.close() (171-174), and MembershipLease.close()/check()
// (lines 59-68, 93-98). Direct import of MembershipLeases fails because TLA-ts does not
// provide host setInterval, and TLA-ts runs an async export as one action, so the await
// boundaries are split into actions:
//
//   startBind      bind() -> #request() lines 114-118 (sync part) and 124-125
//   resolveBindOk  #load promise resolves with membership of recipient "a" (line 118)
//   resolveBindFail #load promise rejects (line 118)
//   resumeBind     #request() post-await lifetime/late checks (lines 119-121)
//   finishBind     bind continuation after await: view.has, lifetime/signal abort
//                  checks, lease construction, active.set, lease.check, updateEngine
//                  (lines 125-144), including expiration at check()
//   abortCaller    caller abort listener -> lease.close(signal.reason) (lines 132,138-139)
//   managerClose   close(): #lifetime.abort + lease.close() (lines 171-174)
//   advance        injected now()/clock passage; 1 tick = 250ms, viewLifetime = 4 ticks
//
// Bounds / assumptions:
//   - clock 0..4 ticks; deadline = request start + 4 (range 4..8).
//   - one recipient "a" and one lease identity (the bind path checks each lease
//     independently; multi-lease shared view is in refresh-model).
//   - load takes membership true/false or fails; a new bind can start after a
//     rejected bind only while no lease was ever created in the single slot.
//   - manager.close is called once; caller aborts once per bind signal (a fresh bind
//     gets a fresh un-aborted signal).
//   - setInterval start/clear is not modeled; it does not affect bind safety.
//   - all properties are safety invariants/@always actions; no liveness.

type Phase = "none" | "loading" | "loadedOk" | "loadedFail" | "ready";
type Reason = "none" | "open" | "closed" | "expired";
type BindState = {
  phase: Phase;
  start: number;
  member: boolean;
};
type LeaseState = {
  created: boolean;
  aborted: boolean;
  deadline: number;
  reason: Reason;
  engine: number;
  everAborted: boolean;
  deadlineAtAbort: number;
  maxDeadline: number;
};

let clock = 0;
let managerClosed = false;
let callerAborted = false;
let bindReq: BindState = { phase: "none", start: 0, member: false };
let lease: LeaseState = {
  created: false,
  aborted: false,
  deadline: 0,
  reason: "none",
  engine: 0,
  everAborted: false,
  deadlineAtAbort: 0,
  maxDeadline: 0,
};
let badInstall = false;
let badTransition = false;

const isActive = (l: LeaseState): boolean => l.created && !l.aborted;

const closeLease = (l: LeaseState, reason: Reason) => {
  if (l.aborted) return;
  l.aborted = true;
  l.reason = reason;
  l.engine = 0;
  if (!l.everAborted) {
    l.everAborted = true;
    l.deadlineAtAbort = l.deadline;
  }
};

const resetBind = () => {
  bindReq.phase = "none";
  bindReq.start = 0;
  bindReq.member = false;
};

export const advance = (delta: 1 | 2) => {
  if (clock + delta > 4) return;
  clock = clock + delta;
};

export const startBind = () => {
  if (bindReq.phase !== "none") return;
  if (lease.created) return;
  if (managerClosed) return; // #request line 116 lifetime.throwIfAborted
  callerAborted = false; // fresh caller AbortSignal for a new bind
  bindReq.phase = "loading";
  bindReq.start = clock;
  bindReq.member = false;
};

export const abortCaller = () => {
  if (callerAborted) return;
  const pending = bindReq.phase !== "none";
  const active = isActive(lease);
  if (!pending && !active) return;
  callerAborted = true;
  if (active) closeLease(lease, "closed");
};

export const managerClose = () => {
  if (managerClosed) return;
  managerClosed = true;
  if (isActive(lease)) closeLease(lease, "closed");
};

export const resolveBindOk = (member: boolean) => {
  if (bindReq.phase !== "loading") return;
  bindReq.phase = "loadedOk";
  bindReq.member = member;
};

export const resolveBindFail = () => {
  if (bindReq.phase !== "loading") return;
  bindReq.phase = "loadedFail";
  bindReq.member = false;
};

export const resumeBind = () => {
  if (bindReq.phase !== "loadedOk" && bindReq.phase !== "loadedFail") return;
  const failed =
    managerClosed ||
    callerAborted ||
    bindReq.phase === "loadedFail" ||
    clock >= bindReq.start + 4;
  if (failed) {
    resetBind();
    return;
  }
  bindReq.phase = "ready";
};

export const finishBind = () => {
  if (bindReq.phase !== "ready") return;
  const start = bindReq.start;
  const member = bindReq.member;
  const allowed = member && !managerClosed && !callerAborted;
  if (!allowed) {
    resetBind();
    return;
  }
  const deadline = start + 4;
  // Constructor + listener + active.set + lease.check() lines 129-142.
  lease.created = true;
  lease.aborted = false;
  lease.deadline = deadline;
  lease.reason = "open";
  lease.engine = 0;
  lease.everAborted = false;
  lease.deadlineAtAbort = 0;
  lease.maxDeadline = deadline;
  if (deadline <= clock) {
    // lease.check() -> closeIfExpired at line 141 (before updateEngine line 142)
    lease.aborted = true;
    lease.reason = "expired";
    lease.engine = 0;
    lease.everAborted = true;
    lease.deadlineAtAbort = deadline;
  } else {
    lease.engine = deadline;
  }
  resetBind();
};

// ---------------------------------------------------------------------------
// Invariants and action properties.
// ---------------------------------------------------------------------------

const sameLease = (a: LeaseState, b: LeaseState): boolean =>
  a.created === b.created &&
  a.aborted === b.aborted &&
  a.deadline === b.deadline &&
  a.reason === b.reason &&
  a.engine === b.engine &&
  a.everAborted === b.everAborted &&
  a.deadlineAtAbort === b.deadlineAtAbort &&
  a.maxDeadline === b.maxDeadline;

export const boundsAndMonitorsHold = () =>
  clock >= 0 && clock <= 4 &&
  (!lease.created || (lease.deadline >= 4 && lease.deadline <= 8)) &&
  !badInstall && !badTransition;

// A closed manager, aborted caller or closed/expired lease never has an active lease.
export const closedOrCallerGoneMeansNoActiveLease = () =>
  (!managerClosed || !isActive(lease)) &&
  (!callerAborted || !isActive(lease)) &&
  (!isActive(lease) || lease.reason === "open");

export const abortedLeasesNeverRevive = () =>
  lease.aborted === lease.everAborted &&
  (!lease.everAborted ||
    (lease.aborted && lease.reason !== "open" && lease.deadline === lease.deadlineAtAbort)) &&
  (!lease.created || lease.aborted || lease.reason === "open") &&
  (!lease.created || !lease.aborted || lease.reason !== "open");

export const deadlinesNeverShorten = () =>
  !lease.created || lease.deadline === lease.maxDeadline;

// Action property: finishBind installs a lease only after all post-await checks, with
// deadline = request start + viewLifetime, and runs lease.check so an expired lease is
// immediately closed expired with updateEngine(0). A rejected ready request clears
// without creating a lease.
/** @always */
export const bindInstallRespectsLookupAndAbortChecks = (before: {
  lease: LeaseState;
  bindReq: BindState;
  clock: number;
  managerClosed: boolean;
  callerAborted: boolean;
}) => {
  let ok = true;
  if (before.bindReq.phase === "ready" && bindReq.phase !== "ready") {
    // finishBind is the only action that leaves ready -> none.
    const allowed =
      before.bindReq.member && !before.managerClosed && !before.callerAborted;
    if (!before.lease.created && lease.created) {
      if (
        !allowed ||
        lease.deadline !== before.bindReq.start + 4
      ) {
        badInstall = true;
        ok = false;
      }
      if (before.clock >= lease.deadline) {
        if (!(lease.aborted && lease.reason === "expired" && lease.engine === 0)) {
          badInstall = true;
          ok = false;
        }
      } else if (lease.aborted || lease.reason !== "open" || lease.engine !== lease.deadline) {
        badInstall = true;
        ok = false;
      }
    } else if (!sameLease(before.lease, lease)) {
      badInstall = true;
      ok = false;
    } else if (allowed && !before.lease.created) {
      // allowed finish must install; no other reason to stay absent.
      badInstall = true;
      ok = false;
    }
  }
  if (before.bindReq.phase === "none" && bindReq.phase === "none") {
    // no-op
  }
  return ok;
};

// Action property: resume of the async request moves loadedOk to ready only when the
// lifetime/caller/load/time checks pass, and failing rejections/checks leave the lease
// unchanged (no installation or updateEngine before finishBind).
/** @always */
export const resumeBindRespectsLifetimeAndDeadline = (before: {
  lease: LeaseState;
  bindReq: BindState;
  clock: number;
  managerClosed: boolean;
  callerAborted: boolean;
}) => {
  let ok = true;
  if (
    (before.bindReq.phase === "loadedOk" || before.bindReq.phase === "loadedFail") &&
    bindReq.phase !== before.bindReq.phase
  ) {
    if (bindReq.phase === "ready") {
      const late = before.clock >= before.bindReq.start + 4;
      if (
        before.bindReq.phase !== "loadedOk" ||
        before.managerClosed ||
        before.callerAborted ||
        late ||
        !sameLease(before.lease, lease)
      ) {
        badTransition = true;
        ok = false;
      }
    } else if (bindReq.phase === "none") {
      if (!sameLease(before.lease, lease)) {
        badTransition = true;
        ok = false;
      }
    } else {
      badTransition = true;
      ok = false;
    }
  }
  return ok;
};

// Action property: abortCaller/managerClose close an active lease with reason closed,
// release engine to 0, keep its deadline, and do not change a pending request's view.
/** @always */
export const closeAndCrashPathsPreserveLeaseRules = (before: {
  lease: LeaseState;
  bindReq: BindState;
  managerClosed: boolean;
  callerAborted: boolean;
}) => {
  let ok = true;
  const closedByManager = !before.managerClosed && managerClosed;
  const abortedByCaller = !before.callerAborted && callerAborted;
  if (closedByManager || abortedByCaller) {
    if (isActive(before.lease)) {
      if (!(lease.aborted && lease.reason === "closed" && lease.engine === 0 && lease.deadline === before.lease.deadline)) {
        badTransition = true;
        ok = false;
      }
    } else if (!sameLease(before.lease, lease)) {
      badTransition = true;
      ok = false;
    }
  }
  return ok;
};
