import assert from "node:assert/strict";
import test from "node:test";
import { digest, nativeBackend, offer, providerCapabilities, publisherId } from "../../contract/test/fixtures.ts";
import { automaticPlacement, automaticProjectPlacement, eligibleMembers, preferSpan } from "../src/placement.ts";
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

function provider(name, changes = {}) {
  const id = "SHA256:" + name[0].repeat(64);
  return { state: "ready", capabilities: { ...providerCapabilities, name, id }, offer: { ...offer, provider: id, ...changes } };
}

const localTiming = { id: "local", workload: "w", mode: "local", state: "succeeded", started: 0, finished: 100 };
const smallGuest = { cpus: 2, memoryMiB: 512 };

function spanTiming(width, elapsed, finished, changes = {}) {
  const members = "abcdef".slice(0, width).split("").map(name => ({
    provider: { name, id: provider(name).capabilities.id }, processes: 1,
    timings: { admissionMs: 0, guest: { queuedMs: 0, bootMs: 0, execMs: 1, stopMs: 0 } },
  }));
  return { id: `span-${finished}`, workload: "w", mode: "span", state: "succeeded", exitCode: 0,
    started: finished - elapsed, finished, remoteProcesses: width - 1,
    receipt: { kind: "span", members, exit: { status: 0 } },
    distribution: { providers: width, usedProviders: width, originProcesses: 1,
      remoteProcesses: width - 1, successfulRemoteProcesses: width - 1 }, ...changes };
}

test("automatic placement compares separate medians and chooses the idlest eligible members", async () => {
  const alpha = provider("alpha", { hostCpuPercent: 85 });
  const beta = provider("beta", { freeCores: 6, hostCpuPercent: 10 });
  const charlie = provider("charlie", { hostCpuPercent: 20 });
  const dead = provider("delta", { freeSlots: 0, hostCpuPercent: 0 });
  const jobs = [localTiming, spanTiming(2, 40, 200), spanTiming(2, 70, 400), spanTiming(2, 900, 1000),
    spanTiming(3, 80, 1100), spanTiming(3, 1, 1200, { workload: "another-command" }),
    spanTiming(3, 1, 1300, { receipt: { kind: "span", members: [] } }),
    spanTiming(3, 1, 1400, { receipt: undefined })];
  const choice = await automaticPlacement(jobs, "w", smallGuest, false, undefined, async () => [alpha, dead, beta, charlie]);
  assert.deepEqual(choice.members?.map(member => member.name), ["charlie", "beta"]);
  assert.match(choice.reason, /70 ms with 2 providers, 80 ms with 3 providers/);
});

test("automatic placement picks the fastest measured width that can run and keeps local on ties", async () => {
  const views = [provider("alpha"), provider("beta"), provider("charlie")];
  const choose = (jobs, count) => automaticPlacement(jobs, "w", smallGuest, false, undefined, async () => views.slice(0, count));
  const three = spanTiming(3, 45, 300);
  const two = spanTiming(2, 80, 200);
  assert.equal((await choose([localTiming, two, three], 3)).members?.length, 3);
  assert.equal((await choose([localTiming, two, three], 2)).members?.length, 2);
  assert.equal((await choose([localTiming, three], 2)).members, undefined);
  assert.equal((await choose([localTiming, two, spanTiming(3, 80, 300)], 3)).members?.length, 2);
  assert.equal((await choose([localTiming, spanTiming(2, 100, 200)], 3)).members, undefined);
});

test("automatic placement spaces trials of smaller unmeasured widths across later invocations", async () => {
  const providers = async () => [provider("alpha"), provider("beta"), provider("charlie"), provider("delta")];
  const choose = jobs => automaticPlacement(jobs, "w", smallGuest, false, undefined, providers);
  const moreLocal = (finished, changes = {}) => ({ ...localTiming, finished, started: finished - 100, ...changes });
  const jobs = [localTiming];
  assert.equal((await choose(jobs)).members?.length, 4);

  jobs.push(spanTiming(4, 150, 300), moreLocal(500), moreLocal(700));
  assert.equal((await choose([...jobs, moreLocal(900, { state: "failed" })])).members, undefined);
  jobs.push(moreLocal(900));
  const trial = await choose(jobs);
  assert.equal(trial.members?.length, 2);
  assert.match(trial.reason, /unmeasured 2-provider Span/);
  assert.equal((await choose([...jobs, { ...spanTiming(2, 1, 950), state: "running", finished: undefined }])).members, undefined);
  assert.equal((await choose([...jobs, spanTiming(2, 1, 950, { receipt: { kind: "span", members: [] } })])).members, undefined);

  jobs.push(spanTiming(2, 85, 1100), spanTiming(2, 80, 1300), spanTiming(2, 90, 1500));
  assert.equal((await choose(jobs)).members?.length, 2);
  jobs.push(spanTiming(2, 85, 1700));
  assert.equal((await choose(jobs)).members?.length, 3);
  const lastTrial = spanTiming(3, 250, 2000);
  assert.equal((await choose([...jobs, lastTrial])).members?.length, 2);
  for (const state of ["failed", "unknown", "lost"]) {
    assert.equal((await choose([...jobs, { ...lastTrial, state }])).members, undefined);
  }
});

test("project automatic placement needs permission for an adaptive Span", async () => {
  const providers = async () => [provider("alpha"), provider("beta"), provider("charlie")];
  const jobs = [localTiming, spanTiming(2, 80, 200)];
  const choose = allowSpan => automaticProjectPlacement(jobs, "w", smallGuest, { native: false, allowSpan }, providers);
  assert.equal((await choose(false)).mode, "fleet");
  const selected = await choose(true);
  assert.equal(selected.mode, "span");
  assert.equal(selected.members.length, 2);
});

test("automatic placement selects only providers that can admit the guest", () => {
  const fleet = [provider("beta"), provider("delta", { freeSlots: 0 }), provider("alpha"),
    provider("charlie", { freeMemoryMiB: 1 }), provider("echo", { freeCores: 1 }), { state: "unreachable" }];
  const size = { cpus: 2, memoryMiB: 512 };
  assert.deepEqual(eligibleMembers(fleet, size, false).map(view => view.capabilities.name), ["alpha", "beta"]);
  assert.deepEqual(eligibleMembers(fleet, size, true), []);
  assert.deepEqual(eligibleMembers(fleet, { memoryMiB: 4096 }, false), []);
  const blocked = provider("bravo");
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
