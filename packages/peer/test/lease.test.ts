import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { membershipProviderId } from "@fabric/contract/membership";
import { LeaseAdmissions, MembershipLeases } from "../src/lease.ts";

const a = membershipProviderId(`SHA256:${"a".repeat(64)}`);
const b = membershipProviderId(`SHA256:${"b".repeat(64)}`);
const second = 1_000_000_000n;

for (const event of ["caller abort", "manager close"]) {
  test(`a ${event} after membership lookup prevents lease installation`, async () => {
    const members = Promise.withResolvers<ReadonlySet<typeof a>>();
    const manager = new MembershipLeases(() => members.promise, () => 0n);
    const caller = new AbortController();
    const updates: bigint[] = [];
    try {
      const pending = manager.bind(a, caller.signal, deadline => updates.push(deadline));
      members.resolve(new Set([a]));
      // The lookup resumes first and queues bind's continuation behind this await.
      await members.promise;
      if (event === "caller abort") caller.abort();
      else manager.close();
      await assert.rejects(pending, { name: "AbortError" });
      assert.deepEqual(updates, []);
    } finally {
      manager.close();
    }
  });
}

test("membership leases expire from request start and discard late replies", async () => {
  let now = 1n;
  let members: Promise<ReadonlySet<typeof a>> = Promise.resolve(new Set([a]));
  const manager = new MembershipLeases(() => members, () => now);
  const updates: bigint[] = [];
  const audit = new LeaseAdmissions();
  try {
    const lease = await manager.bind(a, new AbortController().signal, end => updates.push(end));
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
  const aUpdates: bigint[] = [];
  const bUpdates: bigint[] = [];
  try {
    const leaseA = await manager.bind(a, signal, end => aUpdates.push(end));
    const leaseB = await manager.bind(b, signal, end => bUpdates.push(end));
    now += 250_000_000n;
    members = new Set([a]);
    await manager.refresh();
    assert.deepEqual(aUpdates, [second, now + second]);
    assert.deepEqual(bUpdates, [second, 0n]);
    assert.throws(() => leaseB.check(), /revoked/);
    failure = new Error("seed stopped");
    await manager.refresh();
    assert.equal(leaseA.deadline, now + second);
    await assert.rejects(manager.bind(a, signal, () => {}), /seed stopped/);
    now += second;
    assert.throws(() => leaseA.check(), /expired/);
    assert.equal(aUpdates.at(-1), 0n);
  } finally {
    manager.close();
  }
});

test("a slow membership read cannot block the next refresh or undo a revocation", async () => {
  let now = 0n;
  const delayed = Promise.withResolvers<ReadonlySet<typeof a>>();
  let members: Promise<ReadonlySet<typeof a>> | ReadonlySet<typeof a> = Promise.resolve(new Set([a, b]));
  const manager = new MembershipLeases(() => members, () => now);
  const signal = new AbortController().signal;
  const updates: bigint[] = [];
  try {
    const kept = await manager.bind(a, signal, deadline => updates.push(deadline));
    const revoked = await manager.bind(b, signal, () => {});
    now = second / 4n;
    members = delayed.promise;
    const slow = manager.refresh();
    now = second / 2n;
    members = Promise.resolve(new Set([a]));
    const fresh = manager.refresh();
    assert.notEqual(fresh, slow);
    await fresh;
    assert.throws(() => revoked.check(), /revoked/);
    now = second + 1n;
    delayed.resolve(new Set([a, b]));
    await slow;
    kept.check();
    assert.throws(() => revoked.check(), /revoked/);
    assert.deepEqual(updates, [second, second + second / 2n]);
    now = kept.deadline;
    assert.throws(() => kept.check(), /expired/);
  } finally {
    manager.close();
  }
});

test("an older missing view cannot revoke a lease renewed by a newer view", async () => {
  let now = 0n;
  const oldView = Promise.withResolvers<ReadonlySet<typeof a>>();
  let members: Promise<ReadonlySet<typeof a>> | ReadonlySet<typeof a> = new Set([a]);
  const manager = new MembershipLeases(() => members, () => now);
  const updates: bigint[] = [];
  try {
    const lease = await manager.bind(a, new AbortController().signal, deadline => updates.push(deadline));
    now = second / 4n;
    members = oldView.promise;
    const older = manager.refresh();
    now = second / 2n;
    members = new Set([a]);
    const newer = manager.refresh();
    await newer;
    assert.equal(lease.deadline, second + second / 2n);
    oldView.resolve(new Set());
    await older;
    lease.check();
    assert.deepEqual(updates, [second, second + second / 2n]);
  } finally {
    manager.close();
  }
});

test("an older out-of-order view cannot revive a revocation or replace a newer expiry", async () => {
  let now = 0n;
  const oldView = Promise.withResolvers<ReadonlySet<typeof a>>();
  let members: Promise<ReadonlySet<typeof a>> | ReadonlySet<typeof a> = new Set([a]);
  const manager = new MembershipLeases(() => members, () => now);
  const updates: bigint[] = [];
  try {
    const lease = await manager.bind(a, new AbortController().signal, deadline => updates.push(deadline));
    now = second / 4n;
    members = oldView.promise;
    const older = manager.refresh();
    now = second / 2n;
    members = new Set();
    const newer = manager.refresh();
    await newer;
    assert.throws(() => lease.check(), /revoked/);
    oldView.resolve(new Set([a]));
    await older;
    assert.throws(() => lease.check(), /revoked/);
    assert.deepEqual(updates, [second, 0n]);
  } finally {
    manager.close();
  }
});

for (const outcome of ["the member is still enrolled", "the member was removed", "no fresh view arrives"]) {
  test(`a lease that lapsed while its process stalled holds operations until ${outcome}`, async () => {
    let now = 0n;
    let members: ReadonlySet<typeof a> | undefined = new Set([a]);
    const manager = new MembershipLeases(() => {
      if (!members) throw new Error("seed stopped");
      return members;
    }, () => now);
    const audit = new LeaseAdmissions();
    try {
      const lease = await manager.bind(a, new AbortController().signal, () => {}, 15n * second);
      assert.equal(lease.ready(), undefined);
      if (outcome === "the member was removed") members = new Set([b]);
      if (outcome === "no fresh view arrives") members = undefined;
      now = 3n * second;
      const held = lease.ready();
      assert.ok(held, "a lapsed lease holds operations");
      assert.throws(() => lease.admit(audit), /expired/, "a lapsed lease admits nothing");
      assert.equal(audit.stats().lateAdmissions, 0);
      if (outcome === "no fresh view arrives") {
        await manager.refresh();
        assert.equal(lease.signal.aborted, false);
        now = 16n * second;
        await manager.refresh();
      }
      await held;
      if (outcome === "the member is still enrolled") {
        assert.equal(lease.ready(), undefined);
        assert.equal(lease.deadline, 4n * second);
        lease.admit(audit);
      } else assert.throws(() => lease.check(), outcome === "the member was removed" ? /revoked/ : /expired/);
    } finally {
      manager.close();
    }
  });
}
