import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { EnrolledProviderPool, evaluateGuest, placeFleetJob } from "../src/provider-pool.ts";
import { digest, nativeBackend, offer, providerCapabilities } from "../../contract/test/fixtures.ts";

const refusal = "Work disks need ext4 or XFS on a block device; this home is on tmpfs.";
const root = { sha256: digest, archiveBytes: 512, imageBytes: 4096 };

/** A ready native provider. Every provider here offers the same capacity, so only admission decides the placement. */
function provider(label, capabilities = {}) {
  const id = `SHA256:${label.repeat(64)}`;
  return { state: "ready",
    capabilities: { ...providerCapabilities, id, name: label, backends: [...providerCapabilities.backends, nativeBackend], unavailable: [], ...capabilities },
    offer: { ...offer, provider: id, roots: { cached: [digest], stagingBytes: 1 << 20 } } };
}

// "a" sorts before "b", so a refusing "a" wins every tie unless placement honors its refusal.
const refusing = () => provider("a", { nativeAdmissionRefusal: refusal });
const healthy = () => provider("b");
const id = view => view.capabilities.id;
const job = (fields = {}) => ({ isolation: "guest", where: { kind: "any" }, command: "/bin/true", args: [], cpus: 1, memoryMiB: 512, ...fields });
const pinned = (view, fields) => job({ where: { kind: "provider", id: id(view) }, ...fields });
const restored = view => {
  const { nativeAdmissionRefusal, ...capabilities } = view.capabilities;
  assert.equal(nativeAdmissionRefusal, refusal);
  return { ...view, capabilities };
};

const native = {
  "native-vm backend": { backend: "native-vm" },
  "root image": { root },
  "guest architecture": { architecture: "arm64" },
  "default backend at 128 MiB": { memoryMiB: 128 },
};
const wasm = {
  "wasm backend": { backend: "wasm" },
  "default backend at 64 MiB": { memoryMiB: 64 },
};

const pause = "New admissions resume after maintenance.";
function quiet(kinds, unavailable = []) {
  const view = provider("a", { backends: [], unavailable: [...unavailable, ...kinds.map(kind => ({ kind, why: pause }))] });
  return { ...view, offer: { ...view.offer, freeSlots: 0, freeCores: 0 } };
}

test("quiet plans still reject permanent guest incompatibilities", () => {
  const both = quiet(["wasm", "native-vm"]);
  const portable = quiet(["wasm", "process"], providerCapabilities.unavailable);
  const noStorage = { ...both, offer: { ...both.offer, roots: undefined } };
  for (const [view, fields, reason] of [
    [both, { backend: "wasm", memoryMiB: 4096 }, /at most 2048 MiB/],
    [both, { memoryMiB: 64, cpus: 4 }, /CPU state/],
    [both, { backend: "native-vm", memoryMiB: 64 }, /at least 128 MiB/],
    [noStorage, { needsRoot: true }, /No enrolled root storage/],
    [noStorage, { root }, /No enrolled root storage/],
    [portable, { backend: "native-vm" }, /No native-vm backend/],
    [portable, { memoryMiB: 4096 }, /at most 2048 MiB/],
    [quiet(["native-vm"]), { backend: "wasm" }, /No wasm backend/],
    [quiet(["process"]), {}, /No guest backend/],
  ]) {
    const result = evaluateGuest(job(fields), view, true);
    assert.equal(result.verdict, "incompatible", JSON.stringify(fields));
    assert.match(result.why, reason);
  }
});

test("a quiet provider never receives work even when its advertised backends could run it", () => {
  const view = quiet(["wasm", "native-vm"]);
  view.capabilities.directNetworking = true;
  for (const fields of [{ memoryMiB: 128 }, { backend: "wasm", memoryMiB: 2048 }, { network: "direct", memoryMiB: 4096 }]) {
    const request = job(fields);
    assert.deepEqual(evaluateGuest(request, view, true), { verdict: "waiting", why: pause, availableJobs: 0 });
    assert.equal(placeFleetJob(request, [view]), undefined);
  }
  assert.deepEqual(evaluateGuest(job({ root }), view, true), { verdict: "waiting", why: pause });
});

test("a healthy control places every kind of job on the tie winner", () => {
  const first = provider("a"), second = healthy();
  for (const fields of [...Object.values(native), ...Object.values(wasm)]) {
    assert.equal(placeFleetJob(job(fields), [second, first])?.view.capabilities.id, id(first));
    assert.equal(placeFleetJob(pinned(second, fields), [first, second])?.view.capabilities.id, id(second));
  }
});

for (const [kind, fields] of Object.entries(native)) {
  test(`unpinned work with a ${kind} skips a provider that refuses native admission`, () => {
    const blocked = refusing(), peer = healthy();
    assert.equal(placeFleetJob(job(fields), [blocked, peer])?.view.capabilities.id, id(peer));
    assert.equal(placeFleetJob(job(fields), [peer, blocked])?.view.capabilities.id, id(peer));
    assert.equal(placeFleetJob(job(fields), [blocked]), undefined);
  });

  test(`work with a ${kind} pinned to a provider that refuses native admission is not placed`, () => {
    const blocked = refusing(), peer = healthy();
    assert.equal(placeFleetJob(pinned(blocked, fields), [blocked, peer]), undefined);
    assert.equal(placeFleetJob(pinned(peer, fields), [blocked, peer])?.view.capabilities.id, id(peer));
  });

  test(`work with a ${kind} reaches the provider again once it stops refusing native admission`, () => {
    const recovered = restored(refusing()), peer = healthy();
    assert.equal(placeFleetJob(job(fields), [peer, recovered])?.view.capabilities.id, id(recovered));
    assert.equal(placeFleetJob(pinned(recovered, fields), [recovered, peer])?.view.capabilities.id, id(recovered));
  });
}

for (const [kind, fields] of Object.entries(wasm)) {
  test(`work with a ${kind} stays usable on a provider that refuses native admission`, () => {
    const blocked = refusing(), peer = healthy();
    assert.equal(placeFleetJob(job(fields), [peer, blocked])?.view.capabilities.id, id(blocked));
    assert.equal(placeFleetJob(job(fields), [blocked])?.view.capabilities.id, id(blocked));
    assert.equal(placeFleetJob(pinned(blocked, fields), [blocked, peer])?.view.capabilities.id, id(blocked));
  });
}

/** A pool over stand-in providers. The first grant request stops the schedule, so a placement is recorded and never dispatched. */
function standInPool(views) {
  const dispatched = [];
  const stop = new AbortController();
  const registry = {
    async refresh() {},
    list: () => views,
    target: provider => views.some(view => id(view) === provider) ? { url: `https://${provider.slice(7, 15)}.invalid` } : undefined,
  };
  const client = { async grant(provider, scope) {
    dispatched.push([provider, scope]);
    stop.abort(new Error("stopped at the first grant"));
    throw stop.signal.reason;
  } };
  return { pool: new EnrolledProviderPool(registry, client, {}), dispatched, stop };
}

const noRoot = () => assert.fail("Root staging started");
const stopped = { message: /stopped/ };

test("the fleet pool sends native work to the compatible peer, not to a provider that refuses native admission", async () => {
  for (const fields of Object.values(native)) {
    const { pool, dispatched, stop } = standInPool([refusing(), healthy()]);
    await assert.rejects(pool.schedule([job(fields)], { signal: stop.signal, rootArchive: noRoot }), stopped);
    assert.deepEqual(dispatched, [[id(healthy()), "guest-jobs"]]);
  }
});

test("native work pinned to a provider that refuses native admission queues with its refusal and is never dispatched", async () => {
  for (const fields of Object.values(native)) {
    const blocked = refusing();
    const { pool, dispatched } = standInPool([blocked]);
    const [queued] = await pool.schedule([pinned(blocked, fields)], { deadlineMs: 500, rootArchive: noRoot });
    assert.deepEqual(dispatched, []);
    assert.equal(queued.outcome.status, "queued");
    const [diagnostic, ...others] = queued.outcome.reason;
    assert.deepEqual(others, []);
    assert.equal(diagnostic.provider, id(blocked));
    assert.ok(diagnostic.why.includes(refusal), diagnostic.why);
  }
});

test("the fleet pool still submits wasm work to a refusing provider, and native work once the refusal clears", async () => {
  const cases = [
    ...Object.values(wasm).map(fields => [refusing(), fields]),
    ...Object.values(native).map(fields => [restored(refusing()), fields]),
  ];
  for (const [view, fields] of cases) {
    for (const submitted of [job(fields), pinned(view, fields)]) {
      const { pool, dispatched, stop } = standInPool([healthy(), view]);
      await assert.rejects(pool.schedule([submitted], { signal: stop.signal, rootArchive: noRoot }), stopped);
      assert.deepEqual(dispatched, [[id(view), "guest-jobs"]]);
    }
  }
});

test("a fleet admission turn judges a refusing provider unfit for native work only", async () => {
  const blocked = refusing(), peer = healthy();
  const judge = async fields => {
    const { pool, dispatched, stop } = standInPool([blocked, peer]);
    let verdict;
    const admission = { select(contender, targets, fits) {
      verdict = Object.fromEntries(targets.map(target => [target, fits(target, contender)]));
      stop.abort(new Error("stopped at the first turn"));
      return undefined;
    } };
    await assert.rejects(pool.schedule([job(fields)], { signal: stop.signal, admission, rootArchive: noRoot }), stopped);
    assert.deepEqual(dispatched, []);
    return verdict;
  };
  for (const fields of Object.values(native)) assert.deepEqual(await judge(fields), { [id(blocked)]: false, [id(peer)]: true });
  for (const fields of Object.values(wasm)) assert.deepEqual(await judge(fields), { [id(blocked)]: true, [id(peer)]: true });
});

test("only the provider decides whether a Span member's cores fit", () => {
  const busy = healthy();
  busy.offer.freeCores = 1;
  const wide = pinned(busy, { cpus: 4 });
  assert.equal(placeFleetJob(wide, [busy]), undefined);
  assert.equal(placeFleetJob({ ...wide, spanMember: true }, [busy])?.cpus, 4);
  assert.equal(placeFleetJob({ ...wide, spanMember: true, memoryMiB: busy.offer.freeMemoryMiB + 1 }, [busy]), undefined);
});

test("the pool submits a Span member to a provider that offers fewer free cores", async () => {
  const busy = healthy();
  busy.offer.freeCores = 1;
  const { pool, dispatched, stop } = standInPool([busy]);
  const member = pinned(busy, { cpus: 4 });
  const span = { jobs: [{ provider: id(busy), job: "00000000-0000-4000-8000-000000000001" }], agentBytes: 1 };
  await assert.rejects(pool.schedule([member], { signal: stop.signal, span, onStdin() {} }), stopped);
  assert.deepEqual(dispatched, [[id(busy), "guest-jobs"]]);
});

test("a small second enrollment takes no job that the main provider of its machine could run", () => {
  const sized = (label, host, maxGuestMemoryMiB, capabilities) => provider(label, { host, ...capabilities, limits: { ...providerCapabilities.limits, maxGuestMemoryMiB } });
  const [machine, other] = ["d", "e"].map(digit => digit.repeat(64));
  const small = sized("a", machine, 2048), large = sized("b", machine, 8192), elsewhere = sized("c", other, 1024);
  const full = view => ({ ...view, offer: { ...view.offer, freeSlots: 0, freeCores: 0 } });
  const busier = view => ({ ...view, offer: { ...view.offer, freeSlots: 1 } });
  const place = (views, fields) => placeFleetJob(job(fields), views)?.view.capabilities.id;
  assert.equal(place([small, busier(large)]), id(large), "the small one looks idler");
  assert.equal(place([small, full(large)]), undefined, "the job waits for the main provider");
  assert.equal(place([small, full(large), elsewhere]), id(elsewhere));
  assert.equal(placeFleetJob(pinned(small), [small, large])?.view.capabilities.id, id(small), "a pin still reaches it");
  assert.equal(place([small]), id(small), "nothing stands in for it");
  // The main provider can never run this job, so it does not stand in.
  const blocked = sized("b", machine, 8192, { nativeAdmissionRefusal: refusal });
  assert.equal(place([small, blocked], { backend: "native-vm" }), id(small));
});
