import assert from "node:assert/strict";
import test from "node:test";
import { digest, nativeBackend, offer, providerCapabilities, publisherId } from "../../contract/test/fixtures.ts";
import { automaticPlacement, eligibleMembers, preferSpan } from "../src/placement.ts";
import { hostCpuSampler } from "../src/host-cpu.ts";
import { jobHighlights, localBaseline, refusalSummary, summarizeSpan } from "../src/job-summary.ts";
import { spanFailure, spanGuest } from "../src/fleet.ts";
import { capacitySummary, discoverCommand, machineStatus, publishedCapabilitySummary } from "../src/status.ts";

test("status separates offered cores, per-guest limits and admission failures", () => {
  const capabilities = { ...providerCapabilities, limits: { ...providerCapabilities.limits, cores: 16 },
    nativeAdmissionRefusal: "Cannot allocate work disks." };
  const machine = machineStatus({ state: "ready", capabilities, offer: { ...offer, freeCores: 20 } });
  assert.equal(capacitySummary(machine), "20 CPUs free · up to 16 vCPUs per guest");
  assert.equal(machine.nativeAdmissionRefusal, capabilities.nativeAdmissionRefusal);
});

test("status exposes validated published releases only for ready machines", () => {
  const publishedReleases = [{
    publisher: publisherId,
    artifactManifest: digest,
    capabilities: { "fabric.example": { expose: "./example", contract: 2 } },
  }];
  const ready = machineStatus({
    state: "ready",
    capabilities: { ...providerCapabilities, publishedReleases },
    offer: { ...offer, freeCores: 20 },
  });
  assert.equal(ready.publishedReleases[0]?.artifactManifest, digest);
  assert.equal(ready.publishedReleases[0]?.publisher, publisherId);
  const unreachable = machineStatus({ state: "unreachable", id: providerCapabilities.id, name: "provider-a", lastSeen: 1, why: "gone" });
  assert.equal("publishedReleases" in unreachable, false);
  assert.equal(publishedCapabilitySummary(ready), "fabric.example@2");
});

test("discover prints the pairing command for the announced ID", async t => {
  const log = t.mock.method(console, "log", () => {});
  const { id } = providerCapabilities;
  await discoverCommand([], async () => [{ id, url: "https://127.0.0.1:1234" }]);
  assert.ok(log.mock.calls.some(call => call.arguments.join(" ").endsWith("fabric add --nearby " + id)));
});

test("Span defaults to the smallest guest limit up to 2 GiB and preserves explicit memory requests", () => {
  const member = maxGuestMemoryMiB => ({ capabilities: { limits: { maxGuestMemoryMiB } } });
  const request = { command: ["true"], size: { cpus: 2 } };
  assert.deepEqual(spanGuest(request, [member(4096), member(768)]).size, { cpus: 2, memoryMiB: 768 });
  assert.equal(spanGuest(request, [member(4096)]).size.memoryMiB, 2048);
  assert.equal(spanGuest({ ...request, size: { memoryMiB: 3072 } }, [member(4096)]).size.memoryMiB, 3072);
  assert.deepEqual(request.size, { cpus: 2 });
});

test("only a distributed failure after dispatch with no confirmed refusal warns about side effects", () => {
  const exit = { error: "member lost" };
  assert.equal(spanFailure({ exit, records: [] }).state, "refused");
  const records = [{ exit }];
  assert.equal(spanFailure({ exit: { ...exit, neverStarted: true }, records }).state, "refused");
  const lost = spanFailure({ exit, records });
  assert.equal(lost.state, "unknown");
  assert.match(lost.problem, /member lost.*side effects before retrying/);
  assert.equal(spanFailure({ exit: { status: 7 }, records }), undefined);
});

test("a Span counts each output once, excludes credit and distinguishes an idle provider from an unsuccessful process", () => {
  const origin = { id: "a", name: "same" }, worker = { id: "b", name: "same" };
  const output = { stdout: 5, stderr: 7, credit: 0 };
  const credit = { stdout: 0, stderr: 0, credit: 12 };
  const members = [
    { provider: origin, onlineCpus: 2, transfers: [{ kind: "span-link", peer: "b", received: output, sent: credit }] },
    { provider: worker, onlineCpus: 3, transfers: [{ kind: "span-link", peer: "a", received: credit, sent: { ...output } }] },
  ];
  const root = { provider: origin, exit: { status: 0 }, maxRssKiB: 24 };
  const refused = { provider: worker, exit: { error: "not started", neverStarted: true }, maxRssKiB: null };
  const records = [root, refused];
  const summarize = () => summarizeSpan({ members, records }, origin.id).distribution;
  assert.equal(summarize().usedProviders, 1);
  records.push({ provider: worker, exit: { status: 1 }, maxRssKiB: 48 });
  const distribution = summarize();
  assert.deepEqual(distribution, {
    usedProviders: 2, providers: 2, onlineCpus: 5, originProcesses: 1, remoteProcesses: 1,
    successfulRemoteProcesses: 0, directOutputBytes: 12, peakProcessRssKiB: 48,
  });
  const local = { mode: "local", workload: "w", state: "succeeded", started: 0, finished: 300 };
  const span = { ...local, mode: "span", started: 400, finished: 500, remoteProcesses: 1, distribution };
  assert.equal(preferSpan([span, local], "w").distributed, false);
  records.push({ provider: worker, exit: { status: 0 }, maxRssKiB: null });
  members[1].transfers[0].sent.stderr--;
  delete members[0].onlineCpus;
  const partial = summarize();
  assert.equal(partial.successfulRemoteProcesses, 1);
  assert.equal(partial.onlineCpus, undefined);
  assert.equal(partial.peakProcessRssKiB, undefined);
  assert.equal(partial.directOutputBytes, undefined);
  assert.ok(jobHighlights({ ...span, distribution: partial }).includes("Direct output: unknown"));
  members[1].transfers = [];
  assert.equal(summarize().directOutputBytes, undefined);
});

test("placement reports only comparable local baselines and groups repeated refusals", () => {
  const local = { mode: "local", workload: "w", state: "succeeded", started: 0 };
  const jobs = [1, 7, 2, 9, 5, 4].map(finished => ({ ...local, finished }));
  jobs.push({ ...local, state: "failed", finished: 100 }, { ...local, workload: "other", finished: 99 });
  assert.equal(localBaseline(jobs, "w"), 5);
  assert.equal(localBaseline(jobs, "missing"), undefined);
  const full = { state: "busy", why: "no slots" };
  assert.deepEqual(refusalSummary(["a", "a", "b"].map(name => ({ name, ...full }))), ["a, b · busy: no slots"]);
});

test("automatic placement uses completion order when matching runs overlap", () => {
  const local = { id: "local", workload: "w", mode: "local", state: "succeeded", started: 0, finished: 1000 };
  const oldSpan = { ...local, id: "old-span", mode: "span", state: "succeeded", started: 100, finished: 900, remoteProcesses: 2 };
  for (const state of ["unknown", "lost"]) {
    const newest = { ...oldSpan, id: `new-${state}`, state, started: 50, finished: 1200 };
    const choice = preferSpan([oldSpan, newest, local], "w");
    assert.equal(choice.distributed, false);
    assert.ok(choice.reason.includes(state));
    assert.match(choice.reason, /Check for side effects before retrying/);
  }
});

test("automatic placement filters every timing sample for successful remote work", () => {
  const local = { id: "local", workload: "w", mode: "local", state: "succeeded", started: 0, finished: 100 };
  const span = (id, started, finished, successfulRemoteProcesses, changes = {}) => ({
    id, workload: "w", mode: "span", state: "succeeded", started, finished, remoteProcesses: 1,
    distribution: { providers: 2, usedProviders: 2, originProcesses: 1, remoteProcesses: 1, successfulRemoteProcesses },
    ...changes,
  });
  const latest = span("latest", 1000, 1200, 1);
  const choice = preferSpan([local, latest, span("old-1", 300, 305, 0), span("old-2", 400, 410, 0)], "w");
  assert.equal(choice.distributed, false);
  assert.match(choice.reason, /medians of 100 ms locally and 200 ms distributed/);

  const history = [span("zero-a", 800, 805, 0), span("zero-b", 700, 710, 0),
    span("failed", 600, 603, 1, { state: "failed" }), span("slow-success", 400, 480, 1)];
  const filtered = preferSpan([local, latest, ...history], "w");
  assert.equal(filtered.distributed, false);
  assert.match(filtered.reason, /medians of 100 ms locally and 140 ms distributed/);
});

test("automatic placement does not treat legacy remoteProcesses as successful remote work", () => {
  const local = { id: "local", workload: "w", mode: "local", state: "succeeded", started: 0, finished: 100 };
  const modern = { id: "modern", workload: "w", mode: "span", state: "succeeded", started: 1000, finished: 1200,
    remoteProcesses: 1, distribution: { providers: 2, usedProviders: 2, originProcesses: 1,
      remoteProcesses: 1, successfulRemoteProcesses: 1 } };
  const legacy = { id: "legacy", workload: "w", mode: "span", state: "succeeded", started: 500, finished: 505,
    remoteProcesses: 3 };
  const mixed = preferSpan([local, modern, legacy], "w");
  assert.equal(mixed.distributed, false);
  assert.match(mixed.reason, /medians of 100 ms locally and 200 ms distributed/);

  const legacyLatest = preferSpan([local, { ...legacy, id: "legacy-latest", finished: 1300 }], "w");
  assert.equal(legacyLatest.distributed, false);
  assert.match(legacyLatest.reason, /The last distributed run had no successful child processes/);
});

test("automatic AMD64 image or root placement refuses ARM64 distribution before discovery", async () => {
  const local = { id: "local", workload: "w", mode: "local", state: "succeeded", started: 0, finished: 1000 };
  const choice = await automaticPlacement([local], "w", { memoryMiB: 512 }, true, "amd64");
  assert.equal(choice.members, undefined);
  assert.match(choice.reason, /linux\/amd64/);
  assert.match(choice.reason, /Native Span agents require an ARM64 guest/);
});

test("automatic placement selects only providers that can admit the guest", () => {
  const ready = (name, changes = {}) => {
    const id = "SHA256:" + name[0].repeat(64);
    return { state: "ready", capabilities: { ...providerCapabilities, name, id }, offer: { ...offer, provider: id, ...changes } };
  };
  const fleet = [ready("beta"), ready("delta", { freeSlots: 0 }), ready("alpha"),
    ready("charlie", { freeMemoryMiB: 1 }), ready("echo", { freeCores: 1 }), { state: "unreachable" }];
  const size = { cpus: 2, memoryMiB: 512 };
  assert.deepEqual(eligibleMembers(fleet, size, false).map(view => view.capabilities.name), ["alpha", "beta"]);
  assert.deepEqual(eligibleMembers(fleet, size, true), []);
  assert.deepEqual(eligibleMembers(fleet, { memoryMiB: 4096 }, false), []);
  const blocked = ready("bravo");
  blocked.capabilities.backends = [...providerCapabilities.backends, nativeBackend];
  assert.deepEqual(eligibleMembers([blocked], size, false), [blocked]);
  blocked.capabilities.nativeAdmissionRefusal = "Cannot allocate work disks.";
  assert.deepEqual(eligibleMembers([blocked], size, false), []);
  assert.deepEqual(eligibleMembers([blocked], { memoryMiB: 96 }, false), [blocked]);
});

test("provider CPU use compares counters between offers and omits unavailable samples", () => {
  let clock = 0;
  let times = { busy: 12, idle: 50 };
  const sample = hostCpuSampler(() => times, () => clock);
  assert.equal(sample(), undefined);
  times = { busy: 15, idle: 59 };
  clock = 1000;
  assert.equal(sample(), 25);
  times = { busy: 15, idle: 75 };
  assert.equal(sample(), 25);
  clock = 2000;
  assert.equal(sample(), 0);
  clock = 3000;
  assert.equal(sample(), undefined);
});
