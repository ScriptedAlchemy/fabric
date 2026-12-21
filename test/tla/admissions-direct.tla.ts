// DIRECT CODE CHECK of the real LeaseAdmissions class in packages/peer/src/lease.ts.
// Lines 14-39: record() and stats() are called unchanged through the imported class.
//
// Model bounds / assumptions:
//   - time and deadline range over {0,1,2,3} (literal unions). The source compares bigints;
//     the model converts those literals with BigInt() and the source uses only <, >=, ===.
//   - at most 3 record() calls are made (the records guard). This bounds the actual class's
//     counters and the observation fields; it covers equal, earlier and later deadlines and
//     repeated admissions/refusals at the clock boundary.
//   - only record() is exercised; stats() is read in every state by the invariants.
//   - Refusal observation: LeaseAdmissions keeps the refusal with the maximum deadline
//     (`!this.#refused || deadline > this.#refused.deadline`); equal deadlines retain the
//     first encountered refusal. Native record_admission uses `!refused.time` as a zero-time
//     sentinel, so a native refusal at time 0 can be replaced by a later refusal. This model
//     checks the TypeScript behavior and does not change either implementation.

import { LeaseAdmissions } from "../../packages/peer/src/lease.ts";

const audit = new LeaseAdmissions();

let records = 0;

// Expected results, written from the specification rather than copied from stats().
let expAccepted = 0;
let expLate = 0;
let expExpired = 0;
let hasAdmission = false;
let expLastTime = 0;
let expLastDeadline = 0;
let hasRefusal = false;
let expRefusalTime = 0;
let expRefusalDeadline = 0;

// Mirrors of the actual audit.stats() values, so a failing trace prints the real counters.
let aAccepted = 0;
let aLate = 0;
let aExpired = 0;
let aLastTime = 0;
let aLastDeadline = 0;
let aRefusalTime = 0;
let aRefusalDeadline = 0;

const sync = () => {
  const s = audit.stats();
  aAccepted = s.admittedOperations;
  aLate = s.lateAdmissions;
  aExpired = s.expiredOperations;
  aLastTime = s.lastAdmissionNs;
  aLastDeadline = s.lastAdmissionDeadlineNs;
  aRefusalTime = s.firstRefusalNs;
  aRefusalDeadline = s.firstRefusalDeadlineNs;
};

export const record = (time: 0 | 1 | 2 | 3, deadline: 0 | 1 | 2 | 3, admitted: boolean) => {
  if (records >= 3) return;
  audit.record(BigInt(time), BigInt(deadline), admitted);
  records = records + 1;

  if (admitted) {
    expAccepted = expAccepted + 1;
    if (time >= deadline) expLate = expLate + 1;
    hasAdmission = true;
    expLastTime = time;
    expLastDeadline = deadline;
  } else if (time >= deadline) {
    expExpired = expExpired + 1;
    if (!hasRefusal || deadline > expRefusalDeadline) {
      hasRefusal = true;
      expRefusalTime = time;
      expRefusalDeadline = deadline;
    }
  }
  sync();
};

export const ghostMatchesActual = () =>
  aAccepted === audit.stats().admittedOperations &&
  aLate === audit.stats().lateAdmissions &&
  aExpired === audit.stats().expiredOperations &&
  aLastTime === audit.stats().lastAdmissionNs &&
  aLastDeadline === audit.stats().lastAdmissionDeadlineNs &&
  aRefusalTime === audit.stats().firstRefusalNs &&
  aRefusalDeadline === audit.stats().firstRefusalDeadlineNs;

export const admittedCountMatches = () => aAccepted === expAccepted;

export const expiredRefusalsCountMatches = () => aExpired === expExpired;

// An admitted operation at time >= deadline is counted late (and only those are).
export const lateAdmissionsMatchRule = () =>
  aLate === expLate &&
  aLate === audit.stats().lateAdmissions &&
  (expLate === 0 ? aLate === 0 : aLate > 0);

export const lastAdmissionIsLatestAdmitted = () =>
  !hasAdmission || (aLastTime === expLastTime && aLastDeadline === expLastDeadline);

// Refusals before the deadline are not expiredOperations; refusals at/after it are.
export const refusalObservationIsMaxDeadline = () =>
  !hasRefusal ||
  (aRefusalTime === expRefusalTime && aRefusalDeadline === expRefusalDeadline);

export const boundsHold = () => records >= 0 && records <= 3 && aAccepted <= 3 && aLate <= 3 && aExpired <= 3;
