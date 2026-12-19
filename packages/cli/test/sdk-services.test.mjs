import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { needsFederationBuild } from "../../../test/built-checkout.mjs";
import { capability, Int, unary } from "@fabric/application/contract";
import { providerIdentity } from "@fabric/provider/provider-identity";
import { startLoopbackFleet } from "../src/loopback-fleet.ts";
import { connectServices, createFabric } from "../src/sdk.ts";
import { Counter } from "./support/service-host.mjs";

const release = "b".repeat(64);
const marker = "private-marker-7f3a";

test("typed owner and observer sessions keep independent lifetimes and trace calls without private data", { skip: needsFederationBuild }, async t => {
  await using fleet = await startLoopbackFleet(t.signal);
  process.env.FABRIC_SERVICE_TEST_CALLER = (await providerIdentity(fleet.home)).id;
  await fleet.join("fleet-2", ["--application-host", join(import.meta.dirname, "support/service-host.mjs")]);
  const { home } = fleet;
  const owner = await connectServices("fleet-2", "counters", { home });
  t.after(() => owner.dispose());
  const events = [];
  const onTrace = event => { events.push(event); };

  const visits = await owner.create({ name: "visits", contract: Counter, release, resources: { state: "state" } }, { onTrace });
  assert.equal(await visits.add(7, { onTrace }), 7);
  const [requested, created, called, added] = events;
  assert.equal(requested.call, created.call);
  assert.notEqual(created.call, called.call);
  assert.equal(owner.provider.name, "fleet-2");
  assert.deepEqual({ ...created.provider }, owner.provider);
  assert.deepEqual([requested.phase, requested.operation, requested.release, requested.capability], ["requested", "create", release, Counter.id]);
  assert.deepEqual([created.phase, created.outcome, created.release], ["settled", "succeeded", release]);
  assert.deepEqual([called.operation, called.verb, called.release, added.outcome], ["invoke", "add", release, "succeeded"]);

  {
    await using reader = await connectServices("fleet-2", "counters", { home });
    await assert.rejects(reader.attach("visits", Counter, release, {
      signal: AbortSignal.abort(new Error("reader cancelled")),
    }), /reader cancelled/);
    const view = await reader.attach("visits", Counter, release);
    assert.equal(await view.read(null), 7);
    await assert.rejects(reader.attach("visits", Counter, "c".repeat(64)), { code: "release-mismatch" });
    const Other = capability(Counter.id, 1, { add: unary(Int, Int, "Add to the counter") });
    await assert.rejects(reader.attach("visits", Other), { code: "contract-mismatch" });
  }
  assert.equal(await visits.read(null), 7, "an observer's disposal leaves the service running");

  const traced = [];
  const failure = visits.fail(marker, { onTrace: event => {
    traced.push(event);
    event.provider.name = "changed";
    throw new Error("observer failure");
  } });
  await assert.rejects(failure, error => error.message.includes(marker));
  assert.equal(traced.length, 2);
  assert.ok(Object.isFrozen(traced[1]));
  assert.deepEqual({ ...traced[1].error }, { kind: "other" });
  assert.equal(traced[1].outcome, "error");
  assert.doesNotMatch(JSON.stringify(traced), new RegExp(marker.replaceAll("-", "-?")));
  assert.equal(await visits.add(1, { onTrace: () => Promise.reject(new Error("async observer failure")) }), 8);

  await owner.dispose();
  await using later = await connectServices("fleet-2", "counters", { home });
  await assert.rejects(later.attach("visits", Counter), "the owner's disposal ends the service it created");
});

test("a refused task call traces its request and outcome without its arguments", async t => {
  const home = await mkdtemp(join(tmpdir(), "fabric-trace-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await using fabric = createFabric({ home, releases: { pins: [] } });
  const events = [];
  await assert.rejects(fabric.call("build", ["--token", marker], { onTrace: event => { events.push(event); } }), /No approved provider/);
  assert.deepEqual(events.map(event => [event.subject, event.task, event.phase]), [["task", "build", "requested"], ["task", "build", "settled"]]);
  assert.deepEqual([events[1].outcome, { ...events[1].error }, events[1].ranOn.length], ["refused", { kind: "usage" }, 0]);
  assert.doesNotMatch(JSON.stringify(events), new RegExp(marker));
});
