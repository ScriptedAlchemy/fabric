// SEPARATE MODEL of MembershipLeases refresh ordering (packages/peer/src/lease.ts
// lines 100-175) and the MembershipLease.renew/closeIfExpired rules it drives
// (lines 59-98). MembershipLeases itself cannot be imported by TLA-ts because it
// installs a host setInterval, which TLA-ts does not provide.
//
// Action -> implementation mapping:
//   refreshCall        refresh() lines 147-155,167: close expired, empty check,
//                      250ms throttle, snapshot [...#active], start #request
//   resolveRefreshOk   #load resolves with a membership view (line 118)
//   resolveRefreshFail #load rejects (line 118)
//   resumeRefresh      #request lines 119-121 and promise .catch lines 162-163
//   applyRefresh       promise .then + .finally lines 156-166 (snapshot renew loop,
//                      updateEngine only when !aborted and deadline changed, clear renewing)
//   bindNew            collapsed successful bind (lines 124-144) used to admit a lease
//                      after a refresh request began; the async bind interleavings are
//                      checked exhaustively in bind-model.tla.ts
//   advance            injected now()/clock passage; 1 tick = 250ms
//
// Bounds / assumptions:
//   - clock 0..4 ticks (viewLifetime = 4 ticks, refresh interval = 1 tick).
//   - recipient membership view is one bit for the single modeled recipient "a";
//     both leases are for "a". (The implementation's view.has(recipient) is generic;
//     shared-view behavior over two recipients is covered by the unit tests, and the
//     per-lease renewal branches are what this model checks.)
//   - at most 2 lease identities (lease1 starts active at t=0 deadline=4; lease2 can
//     be admitted once by bindNew), at most 2 concurrent refresh requests.
//   - no manager.close/caller abort in this model (they are covered by bind-model and
//     lease-direct); load failure and request timeout/late arrival are modeled.
//   - setInterval itself is not modeled; refreshCall can occur at any state/time.
//   - properties are safety invariants and @always action properties; no liveness.

type Phase = "none" | "loading" | "loadedOk" | "loadedFail" | "ready";
type Reason = "none" | "open" | "revoked" | "expired";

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

type ReqState = {
  phase: Phase;
  start: number;
  snapshotMask: number;
  member: boolean;
};

const emptyReq = (): ReqState => ({
  phase: "none",
  start: 0,
  snapshotMask: 0,
  member: false,
});

let clock = 0;
let lease1: LeaseState = {
  created: true,
  aborted: false,
  deadline: 4,
  reason: "open",
  engine: 4,
  everAborted: false,
  deadlineAtAbort: 0,
  maxDeadline: 4,
};
let lease2: LeaseState = {
  created: false,
  aborted: false,
  deadline: 0,
  reason: "none",
  engine: 0,
  everAborted: false,
  deadlineAtAbort: 0,
  maxDeadline: 0,
};
let req1: ReqState = emptyReq();
let req2: ReqState = emptyReq();
let renewing: 0 | 1 | 2 = 0;

// Monitors for forbidden outcomes.
let badOldRevoke = false;
let badDeadlineChange = false;
let badFailedRefresh = false;
let badSnapshotNewBinding = false;
let badLateRequest = false;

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

const closeIfExpiredLease = (l: LeaseState): boolean => {
  if (!l.created) return false;
  if (l.deadline > clock) return false;
  closeLease(l, "expired");
  return true;
};

export const advance = (delta: 1 | 2) => {
  if (clock + delta > 4) return;
  clock = clock + delta;
};

export const bindNew = (slot: 1 | 2) => {
  const deadline = clock + 4;
  if (slot === 1) {
    if (lease1.created) return;
    if (req1.phase !== "none" && (req1.snapshotMask & 1) !== 0) badSnapshotNewBinding = true;
    if (req2.phase !== "none" && (req2.snapshotMask & 1) !== 0) badSnapshotNewBinding = true;
    lease1.created = true;
    lease1.aborted = false;
    lease1.deadline = deadline;
    lease1.reason = "open";
    lease1.engine = deadline;
    lease1.everAborted = false;
    lease1.deadlineAtAbort = 0;
    lease1.maxDeadline = deadline;
  } else {
    if (lease2.created) return;
    if (req1.phase !== "none" && (req1.snapshotMask & 2) !== 0) badSnapshotNewBinding = true;
    if (req2.phase !== "none" && (req2.snapshotMask & 2) !== 0) badSnapshotNewBinding = true;
    lease2.created = true;
    lease2.aborted = false;
    lease2.deadline = deadline;
    lease2.reason = "open";
    lease2.engine = deadline;
    lease2.everAborted = false;
    lease2.deadlineAtAbort = 0;
    lease2.maxDeadline = deadline;
  }
};

const resetReq = (which: 1 | 2) => {
  if (which === 1) {
    req1.phase = "none";
    req1.start = 0;
    req1.snapshotMask = 0;
    req1.member = false;
  } else {
    req2.phase = "none";
    req2.start = 0;
    req2.snapshotMask = 0;
    req2.member = false;
  }
};

export const refreshCall = () => {
  // refresh lines 147-149: expire active leases, then empty check.
  closeIfExpiredLease(lease1);
  closeIfExpiredLease(lease2);
  if (!isActive(lease1) && !isActive(lease2)) return;
  // refresh line 151: throttle to the current #renewing.started (< 250ms = < 1 tick).
  if (renewing !== 0) {
    const rStart = renewing === 1 ? req1.start : req2.start;
    if (clock - rStart < 1) return;
  }
  let which: 0 | 1 | 2 = 0;
  if (req1.phase === "none") which = 1;
  else if (req2.phase === "none") which = 2;
  else return;
  // refresh line 155: snapshot the active map at request start.
  const mask = (isActive(lease1) ? 1 : 0) + (isActive(lease2) ? 2 : 0);
  if (which === 1) {
    req1.phase = "loading";
    req1.start = clock;
    req1.snapshotMask = mask;
    req1.member = false;
  } else {
    req2.phase = "loading";
    req2.start = clock;
    req2.snapshotMask = mask;
    req2.member = false;
  }
  // refresh line 167: this.#renewing = { started, done }
  renewing = which;
};

export const resolveRefreshOk = (which: 1 | 2, member: boolean) => {
  if (which === 1) {
    if (req1.phase !== "loading") return;
    req1.phase = "loadedOk";
    req1.member = member;
  } else {
    if (req2.phase !== "loading") return;
    req2.phase = "loadedOk";
    req2.member = member;
  }
};

export const resolveRefreshFail = (which: 1 | 2) => {
  if (which === 1) {
    if (req1.phase !== "loading") return;
    req1.phase = "loadedFail";
    req1.member = false;
  } else {
    if (req2.phase !== "loading") return;
    req2.phase = "loadedFail";
    req2.member = false;
  }
};

export const resumeRefresh = (which: 1 | 2) => {
  if (which === 1) {
    if (req1.phase !== "loadedOk" && req1.phase !== "loadedFail") return;
    const failed = req1.phase === "loadedFail" || clock >= req1.start + 4;
    if (failed) {
      // .catch lines 162-163: closeIfExpired over snapshot leases only.
      if ((req1.snapshotMask & 1) !== 0) closeIfExpiredLease(lease1);
      if ((req1.snapshotMask & 2) !== 0) closeIfExpiredLease(lease2);
      resetReq(1);
      if (renewing === 1) renewing = 0;
      return;
    }
    req1.phase = "ready";
  } else {
    if (req2.phase !== "loadedOk" && req2.phase !== "loadedFail") return;
    const failed = req2.phase === "loadedFail" || clock >= req2.start + 4;
    if (failed) {
      if ((req2.snapshotMask & 1) !== 0) closeIfExpiredLease(lease1);
      if ((req2.snapshotMask & 2) !== 0) closeIfExpiredLease(lease2);
      resetReq(2);
      if (renewing === 2) renewing = 0;
      return;
    }
    req2.phase = "ready";
  }
};

const applyRenew = (l: LeaseState, member: boolean, newDeadline: number) => {
  // MembershipLease.renew lines 79-91.
  if (!l.created || l.aborted) return;
  const oldDeadline = l.deadline;
  if (newDeadline < oldDeadline) {
    closeIfExpiredLease(l);
    if (!member && clock < oldDeadline && l.aborted && l.reason === "revoked") badOldRevoke = true;
    if (l.deadline !== oldDeadline) badDeadlineChange = true;
    return;
  }
  if (!member) {
    closeLease(l, "revoked");
    if (l.deadline !== oldDeadline) badDeadlineChange = true;
    return;
  }
  if (closeIfExpiredLease(l)) {
    if (l.deadline !== oldDeadline) badDeadlineChange = true;
    return;
  }
  if (newDeadline > oldDeadline) {
    l.deadline = newDeadline;
    l.maxDeadline = newDeadline;
    l.engine = newDeadline; // refresh line 160 updateEngine
  }
  if (l.deadline < oldDeadline) badDeadlineChange = true;
};

export const applyRefresh = (which: 1 | 2) => {
  if (which === 1) {
    if (req1.phase !== "ready") return;
    const newDeadline = req1.start + 4;
    if ((req1.snapshotMask & 1) !== 0) applyRenew(lease1, req1.member, newDeadline);
    if ((req1.snapshotMask & 2) !== 0) applyRenew(lease2, req1.member, newDeadline);
    resetReq(1);
    if (renewing === 1) renewing = 0;
  } else {
    if (req2.phase !== "ready") return;
    const newDeadline = req2.start + 4;
    if ((req2.snapshotMask & 1) !== 0) applyRenew(lease1, req2.member, newDeadline);
    if ((req2.snapshotMask & 2) !== 0) applyRenew(lease2, req2.member, newDeadline);
    resetReq(2);
    if (renewing === 2) renewing = 0;
  }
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
  clock >= 0 && clock <= 4 && renewing >= 0 && renewing <= 2 &&
  req1.snapshotMask >= 0 && req1.snapshotMask <= 3 &&
  req2.snapshotMask >= 0 && req2.snapshotMask <= 3 &&
  (!lease1.created || (lease1.deadline >= 4 && lease1.deadline <= 8)) &&
  (!lease2.created || (lease2.deadline >= 4 && lease2.deadline <= 8)) &&
  !badOldRevoke && !badDeadlineChange && !badFailedRefresh && !badSnapshotNewBinding && !badLateRequest;

export const abortedLeasesNeverRevive = () =>
  (!lease1.created ||
    (lease1.aborted === lease1.everAborted &&
      (!lease1.aborted || (lease1.reason !== "open" && lease1.deadline === lease1.deadlineAtAbort)))) &&
  (!lease2.created ||
    (lease2.aborted === lease2.everAborted &&
      (!lease2.aborted || (lease2.reason !== "open" && lease2.deadline === lease2.deadlineAtAbort)))) &&
  (!(lease1.created && !lease1.aborted) || lease1.reason === "open") &&
  (!(lease2.created && !lease2.aborted) || lease2.reason === "open");

export const deadlinesNeverShorten = () =>
  (!lease1.created || (lease1.deadline === lease1.maxDeadline && lease1.engine >= 0)) &&
  (!lease2.created || (lease2.deadline === lease2.maxDeadline && lease2.engine >= 0));

export const snapshotsOnlyExistingLeases = () =>
  (!(req1.phase !== "none" && (req1.snapshotMask & 1) !== 0) || lease1.created) &&
  (!(req1.phase !== "none" && (req1.snapshotMask & 2) !== 0) || lease2.created) &&
  (!(req2.phase !== "none" && (req2.snapshotMask & 1) !== 0) || lease1.created) &&
  (!(req2.phase !== "none" && (req2.snapshotMask & 2) !== 0) || lease2.created);

// Action property: request completions touch only snapshot leases; resume success
// and load settlement touch no lease; failure catch closes only already-expired
// snapshot leases; a lease admitted after the request began is never in its snapshot.
/** @always */
export const refreshTransitionsRespectSnapshotAndExpiry = (before: {
  lease1: LeaseState;
  lease2: LeaseState;
  req1: ReqState;
  req2: ReqState;
  clock: number;
}) => {
  let ok = true;
  for (const [bReq, aReq, which] of [
    [before.req1, req1, 1],
    [before.req2, req2, 2],
  ] as [ReqState, ReqState, number][]) {
    if (bReq.phase === "none" || aReq.phase === bReq.phase) continue;
    if (bReq.phase === "loading") {
      // resolveRefreshOk/Fail changes only the request record.
      ok = ok && sameLease(before.lease1, lease1) && sameLease(before.lease2, lease2);
      continue;
    }
    if (bReq.phase === "ready") {
      // applyRefresh; unsnapshotted leases must be untouched (including engine).
      if ((bReq.snapshotMask & 1) === 0) ok = ok && sameLease(before.lease1, lease1);
      if ((bReq.snapshotMask & 2) === 0) ok = ok && sameLease(before.lease2, lease2);
      continue;
    }
    // loadedOk/loadedFail -> ready (success) or none (failure catch) or loading? not possible.
    if (aReq.phase === "ready") {
      // resumeRefresh success requires a successful load before the view deadline
      // (lease.ts lines 119-120); a failed/late view must reject, never reach ready.
      if (bReq.phase !== "loadedOk" || before.clock >= bReq.start + 4) {
        badLateRequest = true;
        ok = false;
      }
      // resumeRefresh success: no lease changes yet, even snapshot ones.
      ok = ok && sameLease(before.lease1, lease1) && sameLease(before.lease2, lease2);
    } else if (aReq.phase === "none") {
      for (const [was, now, bit] of [
        [before.lease1, lease1, 1],
        [before.lease2, lease2, 2],
      ] as [LeaseState, LeaseState, number][]) {
        if ((bReq.snapshotMask & bit) === 0) {
          ok = ok && sameLease(was, now);
        } else if (was.created && !was.aborted && was.deadline <= before.clock) {
          // closeIfExpired must close it expired and set engine 0.
          if (!(now.aborted && now.reason === "expired" && now.engine === 0 && now.deadline === was.deadline)) {
            badFailedRefresh = true;
            ok = false;
          }
        } else if (!sameLease(was, now)) {
          badFailedRefresh = true;
          ok = false;
        }
      }
    } else {
      ok = false;
    }
  }
  return ok;
};
