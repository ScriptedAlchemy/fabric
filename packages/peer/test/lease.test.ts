import assert from "node:assert/strict";
import test from "node:test";
import { membershipProviderId } from "@fabric/contract/membership";
import { LeaseAdmissions, MembershipLeases } from "../src/lease.ts";

const a = membershipProviderId(`SHA256:${"a".repeat(64)}`);
const b = membershipProviderId(`SHA256:${"b".repeat(64)}`);
const second = 1_000_000_000n;

test("membership leases expire from request start and discard late replies", async () => {
  let now = 1n;
  let members: Promise<ReadonlySet<typeof a>> = Promise.resolve(new Set([a]));
  const manager = new MembershipLeases(() => members, () => now);
  const updates: bigint[] = [];
  const audit = new LeaseAdmissions();
  try {
    const lease = await manager.bind(a, Date.now() + 60_000, new AbortController().signal, end => updates.push(end));
    assert.equal(lease.deadline, 1n + second);
    now += 250_000_000n;
    const joined = Promise.withResolvers<ReadonlySet<typeof a>>();
    members = joined.promise;
    const refresh = manager.refresh();
    assert.equal(manager.refresh(), refresh);
    now = lease.deadline - 1n;
    lease.admit(audit);
    now++;
    const expired = manager.refresh();
    assert.throws(() => lease.check(), /expired/);
    assert.throws(() => lease.admit(audit), /expired/);
    now += 250_000_000n;
    joined.resolve(new Set([a]));
    await expired;
    assert.deepEqual(updates, [1n + second, 0n]);
    assert.deepEqual(audit.stats(), { admittedOperations: 1, lateAdmissions: 0, expiredOperations: 1,
      lastAdmissionNs: Number(second), lastAdmissionDeadlineNs: Number(second + 1n),
      firstRefusalNs: Number(second + 1n), firstRefusalDeadlineNs: Number(second + 1n) });
  } finally {
    manager.close();
  }
});

test("a shared view renews current members and immediately revokes missing members", async () => {
  let now = 0n;
  let members = new Set([a, b]);
  let failure: Error | undefined;
  const manager = new MembershipLeases(() => {
    if (failure) throw failure;
    return members;
  }, () => now);
  const signal = new AbortController().signal;
  const expires = Date.now() + 60_000;
  const aUpdates: bigint[] = [];
  const bUpdates: bigint[] = [];
  try {
    const leaseA = await manager.bind(a, expires, signal, end => aUpdates.push(end));
    const leaseB = await manager.bind(b, expires, signal, end => bUpdates.push(end));
    now += 250_000_000n;
    members = new Set([a]);
    await manager.refresh();
    assert.deepEqual(aUpdates, [second, now + second]);
    assert.deepEqual(bUpdates, [second, 0n]);
    assert.throws(() => leaseB.check(), /revoked/);
    failure = new Error("seed stopped");
    await manager.refresh();
    assert.equal(leaseA.deadline, now + second);
    await assert.rejects(manager.bind(a, expires, signal, () => {}), /seed stopped/);
    now += second;
    assert.throws(() => leaseA.check(), /expired/);
    assert.equal(aUpdates.at(-1), 0n);
  } finally {
    manager.close();
  }
});
