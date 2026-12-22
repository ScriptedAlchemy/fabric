import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { needsFederationBuild } from "../../../test/built-checkout.mjs";
import { events, providerFixture } from "../../../test/provider-fixture.mjs";
import { nativeBackend, offer, providerCapabilities, wasmBackend } from "../../contract/test/fixtures.ts";
import { planProviders } from "../src/live-plan.ts";
import { startLoopbackFleet } from "../src/loopback-fleet.ts";
import { requirements } from "../src/requirements.ts";
import { createFabric } from "../src/sdk.ts";
import { parseRunPlan } from "../src/sdk-task-plan.ts";

function member(capabilities = {}, capacity = {}) {
  return { home: "/primary", view: { state: "ready",
    capabilities: { ...providerCapabilities, platform: "linux", architecture: "amd64", backends: [nativeBackend, wasmBackend],
      directNetworking: true, ...capabilities },
    offer: { ...offer, freeMemoryMiB: 8192, freeGuestBudgetMiB: 8192, roots: { cached: [], stagingBytes: 1 << 30 }, ...capacity } } };
}

const request = { size: { memoryMiB: 8192, cpus: 4 }, network: "direct", timeoutMs: 7_200_000 };
const imagePlan = { request, image: "ci:latest", architecture: "amd64", names: [], distributed: false };
const only = (provider, options = imagePlan, now = offer.at) => planProviders([provider], "/primary", options, now)[0];

test("observed provider fit distinguishes capacity, incompatibility and unknown offers", () => {
  const available = only(member());
  assert.deepEqual(available, { id: providerCapabilities.id, name: "provider-a", sampledAt: offer.at,
    verdict: "available", backend: "native-vm", platform: "linux/amd64", effectiveTimeoutMs: 3_600_000, rootSizePending: true });
  const waiting = only(member({}, { freeSlots: 0 }));
  assert.equal(waiting.verdict, "waiting");
  assert.match(waiting.why, /0 free slots/);
  assert.equal(waiting.effectiveTimeoutMs, 3_600_000);
  assert.equal(waiting.availableJobs, undefined);
  assert.match(only(member({}, { freeMemoryMiB: 8191 })).why, /live headroom/);
  assert.match(only(member({}, { freeMemoryMiB: 4096, freeGuestBudgetMiB: 4096 })).why, /unreserved/);
  const small = only(member({ limits: { ...providerCapabilities.limits, maxGuestMemoryMiB: 4096 } }, { freeSlots: 0 }));
  assert.equal(small.verdict, "incompatible");
  assert.match(small.why, /4096 MiB per guest/);
  assert.match(only(member({}, { roots: undefined })).why, /No enrolled root storage/);
  assert.match(only(member({ architecture: "arm64" })).why, /linux\/arm64.*linux\/amd64/);
  assert.match(only(member(), { ...imagePlan, needs: { platform: "darwin" } }).why, /Requires a darwin host/);
  for (const provider of [providerCapabilities.name, providerCapabilities.id]) {
    const left = only(member(), { ...imagePlan, needs: requirements(["native", `not=${provider}`]) });
    assert.deepEqual([left.verdict, left.why], ["incompatible", "The request leaves out this provider."]);
  }
  assert.equal(only(member(), { ...imagePlan, needs: requirements(["native,not=other"]) }).verdict, "available");
  assert.match(only({ ...member(), home: "/extra" }, { ...imagePlan, primaryOnly: true }).why, /primary enrollment/);
  const stale = only(member({}, { at: offer.at - 61_000 }));
  assert.equal(stale.verdict, "unknown");
  assert.match(stale.why, /stale/);
  assert.equal(stale.availableJobs, undefined);
  const pause = "New admissions resume after maintenance.";
  const paused = only(member({ backends: [], unavailable: [{ kind: "native-vm", why: pause }] }, { freeSlots: 0, freeCores: 0 }));
  assert.equal(paused.verdict, "waiting");
  assert.equal(paused.why, pause);
  const quiet = member({ backends: [], unavailable: [{ kind: "native-vm", why: pause }] }, { freeSlots: 0, freeCores: 0 });
  assert.equal(only(quiet, { ...imagePlan, architecture: "arm64" }).verdict, "incompatible");
  assert.equal(only(quiet, { ...imagePlan, request: { ...request, size: { memoryMiB: 9999 } } }).verdict, "incompatible");
  assert.equal(paused.effectiveTimeoutMs, undefined);
  const { id, name } = providerCapabilities;
  const away = only({ home: "/primary", view: { state: "unreachable", id, name, why: "Connection refused" } }, { ...imagePlan, names: [name] });
  assert.deepEqual(away, { id, name, verdict: "unknown", why: "Connection refused" });
});

test("plans respect native network refusals and use the provider's Wasm fallback for unpinned jobs", () => {
  const blocked = member({ nativeNetworkRefusal: "The launcher has no direct networking" });
  assert.match(only(blocked).why, /launcher has no direct networking/);
  const fallback = only(blocked, { request: { size: { memoryMiB: 64 }, network: "direct", timeoutMs: 10_000 }, names: [] });
  assert.equal(fallback.verdict, "available");
  assert.equal(fallback.backend, "wasm");
  assert.equal(fallback.platform, "linux/arm64");
  assert.equal(fallback.effectiveTimeoutMs, 10_000);
  assert.equal(fallback.availableJobs, 2);
  assert.match(only(member({ directNetworking: undefined })).why, /Direct guest networking is disabled/);
  const unsupportedSpan = only(member(), { ...imagePlan, distributed: true });
  assert.equal(unsupportedSpan.verdict, "incompatible");
  assert.match(unsupportedSpan.why, /Span agent requires a linux\/arm64 guest/);
  const portableSpan = only(blocked, { request: { size: { memoryMiB: 64 }, network: "direct" }, names: [], distributed: true });
  assert.equal(portableSpan.verdict, "available");
  assert.equal(portableSpan.availableJobs, undefined);
});

test("a checked plan counts matching guests against the provider's live reservations", async t => {
  const finish = Promise.withResolvers();
  const provider = await providerFixture(t, {
    limits: { maxCpus: 4, cpuBudget: 20, concurrency: 20, maxMemoryMiB: 2048, memoryBudgetMiB: 4096, memoryFloorMiB: 0, maxSeconds: 60 },
    cleanup: finish.resolve,
    startGuest: () => finish.promise,
  });
  const preview = async (memoryMiB = 512) => only({ home: "/primary", view: { state: "ready", ...await provider.view() } },
    { request: { size: { cpus: 4, memoryMiB } }, names: [] }, Date.now());
  assert.equal((await preview()).availableJobs, 5);
  const first = await provider.submit({ cpus: 4, memoryMiB: 512 });
  assert.equal(first.status, 200);
  assert.equal((await preview()).availableJobs, 4);
  const large = await provider.submit({ cpus: 4, memoryMiB: 2048 });
  assert.equal(large.status, 200);
  const extra = await provider.submit({ cpus: 1, memoryMiB: 1024 });
  assert.equal(extra.status, 200);
  assert.equal((await provider.view()).offer.freeCores, 11);
  assert.equal((await preview()).availableJobs, 1);
  const waiting = await preview(1024);
  assert.equal(waiting.verdict, "waiting");
  assert.equal(waiting.availableJobs, 0);
  assert.match(waiting.why, /unreserved in the declared guest RAM budget/);
  finish.resolve();
  await Promise.all([events(first), events(large), events(extra)]);
  assert.equal((await preview()).availableJobs, 5);
});

test("live headroom limits the estimate independently of CPU load", () => {
  const options = { request: { size: { cpus: 4, memoryMiB: 512 } }, names: [] };
  const waiting = only(member({}, { freeCores: 20, freeSlots: 20, freeMemoryMiB: 500, hostCpuPercent: 0 }), options);
  assert.equal(waiting.verdict, "waiting");
  assert.equal(waiting.availableJobs, 0);
  const available = only(member({}, { freeCores: 20, freeSlots: 20, freeMemoryMiB: 1023, hostCpuPercent: 100 }), options);
  assert.equal(available.verdict, "available");
  assert.equal(available.availableJobs, 1);
});

test("a CLI and SDK provider check shows effective time and quiet state without starting work", { skip: needsFederationBuild }, async t => {
  await using fleet = await startLoopbackFleet(t.signal, ["--max-runtime", "11s", "--max-jobs", "1", "--memory-floor-mib", "0"]);
  await using fabric = createFabric({ home: fleet.home });
  const options = { project: false, placement: { on: "fleet-1" }, memoryMiB: 64, timeout: "19s", deadline: "2s",
    env: { TOKEN: "private-value" }, checkProviders: true };
  const flags = ["--on", "fleet-1", "--no-project", "--memory-mib", "64", "--timeout", "19s", "--deadline", "2s"];
  const args = ["--", "sh", "-c", "touch /private-argument"];
  const { stdout } = await fleet.run(["run", "--dry-run", "--check-providers", "--json", ...flags, ...args]);
  const cli = parseRunPlan(stdout);
  const sdk = await fabric.plan("sh", args.slice(2), options);
  assert.equal(cli.verification, "snapshot");
  assert.deepEqual({ ...cli, eligibility: cli.eligibility.map(({ sampledAt, ...row }) => row) },
    { ...sdk, eligibility: sdk.eligibility.map(({ sampledAt, ...row }) => row) });
  assert.equal(cli.eligibility.length, 1);
  assert.equal(cli.eligibility[0].name, "fleet-1");
  assert.equal(cli.eligibility[0].verdict, "available");
  assert.equal(cli.eligibility[0].availableJobs, 1);
  assert.equal(cli.eligibility[0].effectiveTimeoutMs, 11_000);
  assert.equal(cli.timeoutMs, 19_000);
  assert.equal(cli.deadlineMs, 2000);
  assert.doesNotMatch(JSON.stringify(sdk), /private-value|private-argument/);
  const task = fabric.task("sh", args.slice(2), { project: false, placement: options.placement, timeout: options.timeout, memoryMiB: 64 });
  assert.equal((await task.plan([], { checkProviders: true })).eligibility[0].effectiveTimeoutMs, 11_000);
  const text = await fleet.run(["run", "--dry-run", "--check-providers", ...flags, ...args]);
  assert.match(text.stdout, /Queue deadline 2s[\s\S]*Requested timeout 19s[\s\S]*fleet-1 · available.*1 matching job fits now.*11s/);

  const image = await fabric.plan("true", [], { project: false, placement: { on: "fleet-1" }, checkProviders: true,
    image: "invalid.invalid/ci:no-pull", platform: "linux/amd64", network: "direct" });
  assert.equal(image.platform, "linux/amd64");
  assert.equal(image.deadlineMs, 900_000);
  assert.equal(image.eligibility[0].verdict, "incompatible");
  assert.match(image.eligibility[0].why, /Direct guest networking is disabled/);

  await fleet.run(["quiet", "5m"]);
  const quiet = await fabric.plan("sh", [], options);
  assert.equal(quiet.eligibility[0].verdict, "waiting");
  assert.equal(quiet.eligibility[0].availableJobs, 0);
  assert.match(quiet.eligibility[0].why, /quiet until/);
  assert.equal(existsSync(join(fleet.home, "jobs.sqlite")), false);
  assert.equal(existsSync(join(fleet.home, "image-archives")), false);
});
