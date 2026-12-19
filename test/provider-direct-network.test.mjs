import "./private-home.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { placeFleetJob } from "@fabric/client/provider-pool";
import { events, providerFixture, wasmBackend } from "./provider-fixture.mjs";

const nativeBackend = { kind: "native-vm", cost: "native", hypervisor: "kvm", nativeLinuxImage: "b".repeat(64) };

test("direct guest mounts covering the native resolver are refused before work disk or boot", async t => {
  let allocations = 0;
  const started = [];
  const provider = await providerFixture(t, {
    allowGuestNetwork: true, nativeDirectNetwork: true, guestBackends: [wasmBackend, nativeBackend],
    workDisks: { allocate() { allocations++; throw Error("unexpected work disk allocation"); } },
    startGuest(job) { started.push(job.network); return {}; },
  });
  const where = { kind: "provider", id: provider.key.id };
  for (const at of ["/etc/resolv.conf", "/etc"]) {
    const refused = await provider.submit({
      where, backend: "native-vm", network: "direct", mounts: [{ export: "files", at, mode: "ro" }],
    });
    assert.equal(refused.status, 400, at);
    assert.match(refused.refusal.message, /cover \/etc\/resolv\.conf/, at);
  }
  assert.equal(allocations, 0);
  assert.deepEqual(started, []);
  assert.equal(provider.server.active.size, 0);
});

test("a native launcher without direct networking support refuses pinned direct jobs before work disk and keeps unpinned direct jobs on Wasm", async t => {
  let allocations = 0;
  const started = [];
  const provider = await providerFixture(t, {
    allowGuestNetwork: true, nativeDirectNetwork: false, nativeDirectNetworkReason: "The installed helper has no direct networking support",
    guestBackends: [wasmBackend, nativeBackend],
    workDisks: { allocate() { allocations++; throw Error("unexpected work disk allocation"); } },
    startGuest(job) { started.push(job.network); return {}; },
  });
  const where = { kind: "provider", id: provider.key.id };
  const view = { state: "ready", ...await provider.view() };
  const job = { where, isolation: "guest", command: "true", network: "direct", backend: "native-vm" };
  assert.equal(placeFleetJob(job, [view]), undefined);
  assert.ok(placeFleetJob({ ...job, network: "isolated" }, [view]));
  assert.ok(placeFleetJob({ ...job, backend: "wasm" }, [view]));
  const pinned = await provider.submit({ where, backend: "native-vm", network: "direct" });
  assert.equal(pinned.status, 400);
  assert.match(pinned.refusal.message, /installed helper has no direct networking support/);
  assert.equal(allocations, 0);
  assert.deepEqual(started, []);
  assert.equal(provider.server.active.size, 0);

  const outcome = (await events(await provider.submit({ where, network: "direct" }))).at(-1);
  assert.equal(outcome.status, "done", JSON.stringify(outcome));
  assert.equal(outcome.receipt.network, "direct");
  assert.equal(outcome.receipt.backend.kind, "wasm");
  assert.equal(allocations, 0);
  assert.deepEqual(started, ["direct"]);
});

test("an opted-in provider with a native launcher supporting direct networking admits direct native work", async t => {
  const started = [];
  const provider = await providerFixture(t, {
    allowGuestNetwork: true, nativeDirectNetwork: true, guestBackends: [wasmBackend, nativeBackend],
    startGuest(job) {
      started.push(job.network);
      return { exitCode: 0, backend: nativeBackend };
    },
  });
  const where = { kind: "provider", id: provider.key.id };
  const accepted = await provider.submit({ where, backend: "native-vm", network: "direct" });
  assert.equal(accepted.status, 200);
  const result = (await events(accepted)).at(-1);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(result.receipt.network, "direct");
  assert.equal(result.receipt.backend.kind, "native-vm");
  assert.deepEqual(started, ["direct"]);
});
