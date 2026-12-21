// TLA-ts model of packages/peer/src/lane-memory.ts (LaneMemory), importing the
// implementation directly. Host time is controlled by the model through a
// mocked performance.now (TLA-ts supports replacing this accessor), and the
// policy's sample() returns the same model clock as HostMemorySample.at,
// matching the real policy contract where sample.at is performance.now().
import { LaneMemory, type LaneReservation } from "../../packages/peer/src/lane-memory.ts";

type Time = 0 | 1 | 2;
// Registered timestamp, with 3 meaning "not registered" (Time only reaches 2).
type Stamp = 0 | 1 | 2 | 3;
type Avail = 1 | 2 | 3 | 4;
type BytesMiB = 1 | 2;

const MiB = 1024 * 1024;
const floorMiB = 1;

let now: Time = 0;
let known: boolean = true;
let available: Avail = 4;

performance.now = () => now;

const memory = new LaneMemory({
  floorMiB,
  sample: () => ({ at: now, availableMiB: known ? available : undefined }),
});

// Two persistent reservation slots A and B holding real LaneMemory
// reservations. regAt = 3 means admitted but registered() not yet called;
// regAt = t means registered at model time t.
let slotA: { res: LaneReservation } | null = null;
let regAtA: Stamp = 3;
let bytesA: BytesMiB = 1;

let slotB: { res: LaneReservation } | null = null;
let regAtB: Stamp = 3;
let bytesB: BytesMiB = 1;

// Toggles on every probe so a probe admission is an explored step even when
// it is accepted and immediately released inside the action.
let probeFlip: boolean = false;

// 0 = all admissions matched the contract. 1 = expected reject, actual accept.
// 2 = expected accept, actual reject. Nonzero fails the invariant immediately.
let admissionMismatch: 0 | 1 | 2 = 0;
// Explicit sample-budget observer for accepted admissions.
let acceptedWithinBudget: boolean = true;

const pendingNow = () => {
  let total = 0;
  if (slotA !== null && (regAtA === 3 || regAtA >= now)) total += bytesA;
  if (slotB !== null && (regAtB === 3 || regAtB >= now)) total += bytesB;
  return total;
};

const expectedAccept = (bytes: BytesMiB) => {
  const pending = pendingNow();
  return known && available - floorMiB - pending >= bytes;
};

const recordAdmission = (expected: boolean, actual: boolean) => {
  if (expected !== actual) {
    admissionMismatch = expected ? 2 : 1;
  }
};

export const admitA = (bytes: BytesMiB) => {
  if (slotA !== null || admissionMismatch !== 0) return;
  const expected = expectedAccept(bytes);
  const r = memory.admit(bytes * MiB);
  const actual = typeof r === "object";
  recordAdmission(expected, actual);
  if (expected && actual) {
    acceptedWithinBudget = acceptedWithinBudget && known && available - floorMiB >= pendingNow() + bytes;
    slotA = { res: r as LaneReservation };
    regAtA = 3;
    bytesA = bytes;
  }
};

export const admitB = (bytes: BytesMiB) => {
  if (slotB !== null || admissionMismatch !== 0) return;
  const expected = expectedAccept(bytes);
  const r = memory.admit(bytes * MiB);
  const actual = typeof r === "object";
  recordAdmission(expected, actual);
  if (expected && actual) {
    acceptedWithinBudget = acceptedWithinBudget && known && available - floorMiB >= pendingNow() + bytes;
    slotB = { res: r as LaneReservation };
    regAtB = 3;
    bytesB = bytes;
  }
};

// Probes a third concurrent admission with both slots live, without retaining it:
// when accepted, the fresh reservation is released inside the same atomic
// action. This checks pending sums of A + B + candidate across all slots.
export const probe = (bytes: BytesMiB) => {
  if (slotA === null || slotB === null || admissionMismatch !== 0) return;
  const expected = expectedAccept(bytes);
  const r = memory.admit(bytes * MiB);
  const actual = typeof r === "object";
  if (expected && actual) {
    acceptedWithinBudget = acceptedWithinBudget && known && available - floorMiB >= pendingNow() + bytes;
    (r as LaneReservation).release();
  }
  recordAdmission(expected, actual);
  probeFlip = !probeFlip;
};

export const registerA = () => {
  if (slotA === null || regAtA !== 3 || admissionMismatch !== 0) return;
  slotA.res.registered();
  regAtA = now;
};

export const registerB = () => {
  if (slotB === null || regAtB !== 3 || admissionMismatch !== 0) return;
  slotB.res.registered();
  regAtB = now;
};


// Calls registered() a second time at a later time. LaneMemory uses ??=, so
// the first registration timestamp must remain in force (shadow regAt is
// deliberately left unchanged; any overwrite is exposed by a later admission).
export const reRegisterA = () => {
  if (slotA === null || regAtA === 3 || admissionMismatch !== 0) return;
  slotA.res.registered();
  probeFlip = !probeFlip;
};

export const reRegisterB = () => {
  if (slotB === null || regAtB === 3 || admissionMismatch !== 0) return;
  slotB.res.registered();
  probeFlip = !probeFlip;
};

export const releaseA = () => {
  if (slotA === null || admissionMismatch !== 0) return;
  slotA.res.release();
  slotA = null;
  regAtA = 3;
  bytesA = 1;
};

export const releaseB = () => {
  if (slotB === null || admissionMismatch !== 0) return;
  slotB.res.release();
  slotB = null;
  regAtB = 3;
  bytesB = 1;
};

// Host time advances monotonically (performance.now is monotonic).
export const advanceTime = (next: Time) => {
  if (next <= now || admissionMismatch !== 0) return;
  now = next;
};

// A later host sample can report any availability, or undefined.
export const setHostAvailable = (isKnown: boolean, avail: Avail) => {
  if (!isKnown && avail !== 1) return;
  if (known === isKnown && available === avail) return;
  known = isKnown;
  available = avail;
};

// Every admission decision agrees with the contract:
// accept iff known and availableMiB - floorMiB - pending(at) >= bytes,
// where pending counts every live lane that is unregistered or registered at
// a sample time at or after its registration timestamp.
export const admissionsMatchContract = () => admissionMismatch === 0;

// Pending bytes are at most two live 1..2 MiB lanes.
export const pendingWithinSlotBounds = () => pendingNow() <= 4;

// Every accepted admission satisfied pending + bytes + floorMiB <= sampled
// availableMiB at its sample time.
export const acceptedWithinSampleBudget = () => acceptedWithinBudget;

// The implementation's performance.now() is bound to the model clock.
export const mockClockBinding = () => performance.now() === now;
