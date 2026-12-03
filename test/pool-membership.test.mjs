import assert from "node:assert/strict";
import { setImmediate as drain } from "node:timers/promises";
import test from "node:test";
import { followReservedSlots } from "../federation/fabric/pool-membership.mjs";

function fixture({ addMember, discover, policy } = {}) {
  const primary = "https://primary.test";
  const links = address => [{ kind: "tcp", address, prefix: 24 }];
  const offers = ["1", "2"].map(n => ({ origin: "https://leaf" + n + ".test", advert: { api: 1,
    kernel: { digest: "kernel", cpuHotplug: true, learnedPlacement: true, cpuLimit: 4, maxPlacementMembers: 4 },
    roles: ["secondary"], freeCores: 1, maxGuestMemoryMiB: 256,
    trustedPeers: [primary], links: links("10.0.0." + n), lz4: true } }));
  const lifetime = new AbortController(), listeners = new Set(), events = [], attempts = [];
  const leader = { origin: primary, member: { lifetime }, advert: { kernel: { digest: "kernel" },
    links: links("10.0.0.3"), trustedPeers: offers.map(o => o.origin), maxGuestMemoryMiB: 256, lz4: true },
    provider: { addMember: async (id, request) => { attempts.push(request); return await addMember?.(request); } } };
  const follower = followReservedSlots({ layout: [leader, { origin: "https://initial.test", advert: { lz4: true } }],
    reserve: [{ slot: "third", cpus: 1 }], policy, listeners, current: () => true, onEvent: e => events.push(e),
    discover: async () => discover ? await discover(offers) : offers });
  follower.event({ type: "accepted", id: "guest" });
  const boot = () => follower.event({ type: "booted" });
  const refresh = () => { for (const f of listeners) f(); };
  return { offers, lifetime, attempts, events, boot, close: follower.close, refresh, listeners };
}

test("ambiguous HTTP or lost replies never send a second add for the slot", async () => {
  for (const failure of [{ status: 408 }, { status: 409, name: "MemberConflict" }, { status: 502 }, {}]) {
    const state = fixture({ addMember: () => { throw Object.assign(new Error("delivery unknown"), failure); } });
    try {
      state.boot(); await drain();
      state.refresh(); await drain();
      assert.equal(state.attempts.length, 1);
      assert.equal(state.events.filter(e => e.type === "member-error").length, 1);
    } finally { state.close(); }
  }
});

test("a definitive admission rejection can try the next eligible remote", async () => {
  const state = fixture({ addMember: ({ provider }) => {
    if (provider === "https://leaf1.test") throw Object.assign(new Error("busy"), { status: 409, name: "Busy" });
    return { online: "0-2" };
  } });
  try {
    state.boot(); await drain();
    assert.deepEqual(state.attempts.map(a => a.provider), state.offers.map(o => o.origin));
    assert.equal(state.events.at(-1).member.online, "0-2");
  } finally { state.close(); }
});

test("registration bursts coalesce and a withdrawn primary cannot send a pending add", async () => {
  const probe = Promise.withResolvers();
  let passes = 0;
  const state = fixture({ discover: async offers => ++passes === 1 ? await probe.promise : offers });
  try {
    state.boot(); await drain();
    for (let i = 0; i < 30; i++) state.refresh();
    probe.resolve([]);
    await drain();
    assert.equal(passes, 2);
    assert.equal(state.attempts.length, 1);
  } finally { state.close(); }

  const delayed = Promise.withResolvers();
  const withdrawn = fixture({ discover: () => delayed.promise });
  withdrawn.boot(); await drain();
  withdrawn.lifetime.abort();
  delayed.resolve(withdrawn.offers);
  await drain();
  assert.deepEqual(withdrawn.attempts, []);
  assert.equal(withdrawn.listeners.size, 0);
  withdrawn.close();
});

test("stopping while admission is in flight suppresses late events", async () => {
  const pending = Promise.withResolvers();
  const state = fixture({ addMember: () => pending.promise });
  state.boot(); await drain();
  assert.equal(state.attempts.length, 1);
  state.close();
  pending.resolve({ online: "0-2" });
  await drain();
  assert.equal(state.events.at(-1).type, "booted");
  assert.equal(state.listeners.size, 0);
});

test("a reserved residency slot requires the full guest width on the joining provider", async () => {
  const state = fixture({ policy: { placement: "residency" } });
  try {
    state.offers[0].advert.kernel.maxResidencyMembers = 2;
    state.offers[1].advert.kernel.maxResidencyMembers = 3;
    state.boot(); await drain();
    assert.deepEqual(state.attempts.map(r => r.provider), [state.offers[1].origin]);
  } finally { state.close(); }
});

test("an incompatible advert is skipped before issuing a lease request", async () => {
  for (const change of [a => delete a.maxGuestMemoryMiB, a => a.lz4 = false,
    a => a.kernel.maxPlacementMembers = 2, a => a.trustedPeers = "https://primary.test"]) {
    const state = fixture({ policy: { placement: "learned" } });
    try {
      change(state.offers[0].advert);
      state.boot(); await drain();
      assert.deepEqual(state.attempts.map(r => r.provider), [state.offers[1].origin]);
    } finally { state.close(); }
  }
});
