// DIRECT CODE CHECK of the real MembershipLease and LeaseAdmissions classes from
// packages/peer/src/lease.ts (lines 14-39 and 41-98).
//
// Model bounds / assumptions:
//   - clock ranges 0..5; initial lease deadline is 3ns-equivalent ticks.
//   - renew deadline parameter ranges 1..5; advance delta is 1 or 2.
//   - at most 3 admit() calls are recorded (admits guard), bounding the actual
//     LeaseAdmissions counters. close/check do not record, and clock is capped, so the
//     state space is finite.
//   - the view supplied to renew() either contains recipient "a" or is empty.
//   - error/abort signals are the real AbortController/AbortSignal in lease.ts.
//   The ghost variables below only mirror observable values (deadline, aborted,
//   reason, audit stats) and monitor forbidden outcomes so violations print readable
//   traces. Every safety invariant also reads the real imported object.

import { LeaseAdmissions, MembershipLease } from "../../packages/peer/src/lease.ts";

let clock = 0;
let admits = 0;

const audit = new LeaseAdmissions();
const lease = new MembershipLease("a" as any, 3n, () => BigInt(clock), () => {});

// Ghost mirrors of the real object (printed in traces, sync-checked).
let gDeadline = 3;
let gAborted = false;
let gReason: "open" | "closed" | "revoked" | "expired" = "open";
let gAccepted = 0;
let gLate = 0;
let gExpired = 0;
let gLastTime = 0;
let gLastDeadline = 0;
let gRefusalTime = 0;
let gRefusalDeadline = 0;

// Ghost properties/monitors.
let maxDeadline = 3;
let everAborted = false;
let deadlineAtAbort = 3;
let everAdmittedAtOrAfterDeadline = false;
let everAdmittedWhileAborted = false;
let badAdmit = false;
let badCheck = false;
let badOldRevoke = false;
let badDeadlineShorten = false;
let badRevive = false;

const sync = () => {
  const s = audit.stats();
  const d = Number(lease.deadline);
  if (d > maxDeadline) maxDeadline = d;
  gDeadline = d;
  gAborted = lease.signal.aborted;
  gAccepted = s.admittedOperations;
  gLate = s.lateAdmissions;
  gExpired = s.expiredOperations;
  gLastTime = s.lastAdmissionNs;
  gLastDeadline = s.lastAdmissionDeadlineNs;
  gRefusalTime = s.firstRefusalNs;
  gRefusalDeadline = s.firstRefusalDeadlineNs;
  if (lease.signal.aborted && !everAborted) {
    everAborted = true;
    deadlineAtAbort = d;
  }
};

export const advance = (delta: 1 | 2) => {
  if (clock + delta > 5) return;
  clock = clock + delta;
  sync();
};

export const admit = () => {
  if (admits >= 3) return;
  const beforeAccepted = audit.stats().admittedOperations;
  const wasAborted = lease.signal.aborted;
  const beforeDeadline = Number(lease.deadline);
  const shouldAllow = !wasAborted && clock < beforeDeadline;
  let threw = false;
  try {
    lease.admit(audit);
  } catch (e) {
    threw = true;
  }
  admits = admits + 1;
  const afterAccepted = audit.stats().admittedOperations;
  if (afterAccepted > beforeAccepted && wasAborted) everAdmittedWhileAborted = true;
  if (afterAccepted > beforeAccepted && clock >= beforeDeadline) everAdmittedAtOrAfterDeadline = true;
  if ((afterAccepted > beforeAccepted) !== shouldAllow) badAdmit = true;
  if (afterAccepted !== beforeAccepted + (shouldAllow ? 1 : 0)) badAdmit = true;
  if (threw !== !shouldAllow) badAdmit = true;
  if (!wasAborted && lease.signal.aborted) gReason = "expired";
  sync();
};

export const check = () => {
  const wasAborted = lease.signal.aborted;
  const wasExpired = clock >= Number(lease.deadline);
  const shouldPass = !wasAborted && !wasExpired;
  let threw = false;
  try {
    lease.check();
  } catch (e) {
    threw = true;
  }
  if (threw === shouldPass) badCheck = true;
  if (!wasAborted && lease.signal.aborted) gReason = "expired";
  sync();
};

export const close = () => {
  const wasAborted = lease.signal.aborted;
  lease.close();
  if (!wasAborted && lease.signal.aborted) gReason = "closed";
  sync();
};

export const renew = (deadline: 1 | 2 | 3 | 4 | 5, allow: boolean) => {
  const wasAborted = lease.signal.aborted;
  const beforeDeadline = Number(lease.deadline);
  const view = new Set(allow ? ["a"] : []) as any;
  lease.renew(view, BigInt(deadline));
  const afterDeadline = Number(lease.deadline);

  if (afterDeadline < beforeDeadline) badDeadlineShorten = true;

  if (!wasAborted && lease.signal.aborted) {
    if (deadline < beforeDeadline) {
      if (clock >= beforeDeadline) gReason = "expired";
    } else if (!allow) {
      gReason = "revoked";
    } else if (clock >= beforeDeadline) {
      gReason = "expired";
    }
    // An older (smaller-deadline) missing view must only run closeIfExpired and
    // return; while the lease is still live it must not revoke it.
    if (deadline < beforeDeadline && !allow && clock < beforeDeadline) badOldRevoke = true;
  }

  if (wasAborted && (!lease.signal.aborted || afterDeadline !== beforeDeadline)) badRevive = true;
  sync();
};

export const ghostMatchesActual = () => {
  const s = audit.stats();
  return (
    gDeadline === Number(lease.deadline) &&
    gAborted === lease.signal.aborted &&
    gAccepted === s.admittedOperations &&
    gLate === s.lateAdmissions &&
    gExpired === s.expiredOperations &&
    gLastTime === s.lastAdmissionNs &&
    gLastDeadline === s.lastAdmissionDeadlineNs &&
    gRefusalTime === s.firstRefusalNs &&
    gRefusalDeadline === s.firstRefusalDeadlineNs &&
    (gAborted === (gReason !== "open"))
  );
};

export const boundsHold = () =>
  clock >= 0 && clock <= 5 && admits >= 0 && admits <= 3 && gDeadline >= 1 && gDeadline <= 5;

// An expired, closed or revoked lease never admits: no admit call returns/accepted
// unless the lease was un-aborted and time < deadline at the call.
export const neverAdmitsWhenForbidden = () =>
  !badAdmit && !everAdmittedWhileAborted && !everAdmittedAtOrAfterDeadline &&
  (audit.stats().admittedOperations === 0 ||
    audit.stats().lastAdmissionNs < audit.stats().lastAdmissionDeadlineNs);

export const checkNeverPassesWhenForbidden = () => !badCheck;

export const lateAdmissionsStayZero = () => audit.stats().lateAdmissions === 0;

export const renewalNeverShortensDeadline = () =>
  Number(lease.deadline) >= maxDeadline && !badDeadlineShorten;

export const abortedLeaseNeverRevivesOrMovesDeadline = () =>
  !badRevive && (!everAborted || (lease.signal.aborted && Number(lease.deadline) === deadlineAtAbort));

export const olderMissingViewDoesNotRevokeRenewedLease = () => !badOldRevoke;
