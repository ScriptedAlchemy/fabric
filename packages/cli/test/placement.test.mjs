import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { control as fleetBoundary } from "./support/fleet-image-boundaries.mjs";
import { digest, nativeBackend, offer, providerCapabilities, publisherId } from "../../contract/test/fixtures.ts";
import { assertMembersBoot, automaticPlacement, automaticProjectPlacement, eligibleMembers } from "../src/placement.ts";
import { hostCpuSampler, idleCores } from "../src/host-cpu.ts";
import { jobHighlights, localBaseline, refusalSummary, summarizeSpan } from "../src/job-summary.ts";
import { spanFailure, spanGuest } from "../src/fleet.ts";
import { capacitySummary, discoverCommand, machineStatus, publishedCapabilitySummary } from "../src/status.ts";
import { UsageError } from "../src/usage.ts";
import { parseRunArgs } from "../src/run.ts";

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
  const member = maxGuestMemoryMiB => ({ capabilities: { limits: { cores: 2, maxGuestMemoryMiB } } });
  const request = { command: ["true"], size: { cpus: 2 } };
  assert.deepEqual(spanGuest(request, [member(4096), member(768)]).size, { cpus: 2, memoryMiB: 768 });
  assert.equal(spanGuest(request, [member(4096)]).size.memoryMiB, 2048);
  assert.equal(spanGuest({ ...request, size: { memoryMiB: 3072 } }, [member(4096)]).size.memoryMiB, 3072);
  assert.deepEqual(request.size, { cpus: 2 });
});

test("Span refuses an impossible member size but lets busy members queue", () => {
  const member = (name, cores, maxGuestMemoryMiB) => ({ capabilities: { name, limits: { cores, maxGuestMemoryMiB } },
    offer: { freeCores: 0, freeMemoryMiB: 0 } });
  const members = [member("large", 8, 32768), member("small", 4, 8192)];
  const request = { command: ["true"], size: { cpus: 4, memoryMiB: 8192 } };
  assert.deepEqual(spanGuest(request, members).size, request.size);
  assert.throws(() => spanGuest({ ...request, size: { cpus: 5 } }, members), /5 vCPUs.*small allows at most 4/);
  assert.throws(() => spanGuest({ ...request, size: { memoryMiB: 16384 } }, members, true), /16384 MiB.*small allows at most 8192 MiB/);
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
  records.push({ provider: worker, exit: { status: 0 }, maxRssKiB: null });
  members[1].transfers[0].sent.stderr--;
  delete members[0].onlineCpus;
  const partial = summarize();
  assert.equal(partial.successfulRemoteProcesses, 1);
  assert.equal(partial.onlineCpus, undefined);
  assert.equal(partial.peakProcessRssKiB, undefined);
  assert.equal(partial.directOutputBytes, undefined);
  assert.ok(jobHighlights({ distribution: partial }).includes("Direct output: unknown"));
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

test("only verified remote work can train automatic placement", async () => {
  const providers = async () => [provider("alpha"), provider("beta")];
  const choose = jobs => automaticPlacement(jobs, "w", smallGuest, false, undefined, providers);
  const verified = spanTiming(2, 80, 300);
  const missing = spanTiming(2, 1, 200, { receipt: undefined });
  const failedRemote = spanTiming(2, 1, 210);
  failedRemote.distribution.successfulRemoteProcesses = 0;
  assert.equal((await choose([])).members, undefined);
  assert.equal((await choose([{ ...localTiming, workload: "other" }])).members, undefined);
  for (const job of [missing, failedRemote]) {
    assert.equal((await choose([localTiming, job])).members, undefined);
  }
  const choice = await choose([localTiming, missing, failedRemote, verified, spanTiming(2, 200, 600)]);
  assert.equal(choice.members, undefined);
  assert.match(choice.reason, /100 ms locally, 140 ms with 2 providers/);
});

test("automatic placement uses completion order when matching runs overlap", async () => {
  const choose = jobs => automaticPlacement(jobs, "w", smallGuest, false, undefined, async () => [provider("a"), provider("b")]);
  const span = spanTiming(2, 60, 150);
  for (const state of ["unknown", "lost"]) {
    const newest = { ...span, id: "new", state, started: 50, finished: 200 };
    const choice = await choose([span, newest, localTiming]);
    assert.equal(choice.members, undefined);
    assert.ok(choice.reason.includes(state));
    assert.match(choice.reason, /Check for side effects before retrying/);
    assert.equal((await choose([{ ...newest, workload: "other" }, span, localTiming])).members.length, 2);
    assert.equal((await choose([{ ...localTiming, started: 210, finished: 310 }, { ...newest, mode: "local" }, span])).members.length, 2);
  }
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
    started: finished - elapsed, finished,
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
  assert.deepEqual(eligibleMembers(fleet, size).map(view => view.capabilities.name), ["alpha", "beta"]);
  assert.deepEqual(eligibleMembers(fleet, size, "native-vm"), []);
  assert.deepEqual(eligibleMembers(fleet, { memoryMiB: 4096 }), []);
  const blocked = provider("bravo");
  blocked.capabilities.backends = [...providerCapabilities.backends, nativeBackend];
  assert.deepEqual(eligibleMembers([blocked], size), [blocked]);
  blocked.capabilities.nativeAdmissionRefusal = "Cannot allocate work disks.";
  assert.deepEqual(eligibleMembers([blocked], size), []);
  assert.deepEqual(eligibleMembers([blocked], { memoryMiB: 96 }), [blocked]);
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

test("idle cores follow the busiest of the last ten readings and need all ten", () => {
  const cores = idleCores(20, 20);
  for (let i = 0; i < 9; i++) cores.record(20);
  assert.equal(cores.idle(), 0);
  cores.record(71);
  assert.equal(cores.idle(), 5);
  for (let i = 0; i < 9; i++) cores.record(20);
  assert.equal(cores.idle(), 5);
  cores.record(20);
  assert.equal(cores.idle(), 16);
  cores.record(undefined);
  assert.equal(cores.idle(), 0);
  // Eight cores of quota on a 112-core host. The reading covers the host, so its busy cores count against the quota.
  const quota = idleCores(8, 112);
  const settle = percent => { for (let i = 0; i < 10; i++) quota.record(percent); return quota.idle(); };
  assert.equal(settle(7), 0);
  assert.equal(settle(3), 4);
  assert.equal(settle(0), 8);
});

// `fabric run --distributed` through the real runFleet selection. A private copy of fleet.ts sees the existing stand-in
// enrollment, a project export that records its providers, and the real span.ts whose member preparation records
// the providers it would dispatch to. Nothing boots and nothing is exported.
const distributedRun = await (async () => {
  const record = globalThis.fabricDirectSelection = { published: [], dispatched: [] };
  const stub = source => "data:text/javascript," + encodeURIComponent(source);
  const span = new URL("../src/span.ts", import.meta.url).href;
  const project = stub(`export async function projectExport(home, { providers, name, mode = "rw" }) {
    globalThis.fabricDirectSelection.published.push([...providers]);
    return { mount: { export: name, at: "/workspace", mode }, async [Symbol.asyncDispose]() {} };
  }`);
  const members = stub(`export * from ${JSON.stringify(span)};
  export async function prepareSpanMembers(selected) {
    globalThis.fabricDirectSelection.dispatched.push(selected.map(view => view.capabilities.id));
    throw Object.assign(new Error("dispatch recorded"), { dispatchRecorded: true });
  }`);
  const boundaries = new URL("./support/fleet-image-boundaries.mjs", import.meta.url).href;
  const redirect = new Map([["./enrollment.ts", boundaries], ["@fabric/guest/rdma", boundaries], ["./project.ts", project], ["./span.ts", members]]);
  // fleet.ts imports span.ts when it runs, so the hook stays registered. It matches only this private copy.
  registerHooks({ resolve(specifier, context, next) {
    if (context.parentURL?.endsWith("/cli/src/fleet.ts?direct-selection") && redirect.has(specifier)) {
      return { url: redirect.get(specifier), shortCircuit: true };
    }
    return next(specifier, context);
  } });
  const { runFleet } = await import("../src/fleet.ts?direct-selection");
  return async (t, views, { memoryMiB, members, needs, cpus = 1, network = "direct" } = {}) => {
    const home = await mkdtemp(join(tmpdir(), "fabric-direct-selection-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    // The options `fabric run --distributed` hands to runFleet. A Span list and requirements come from fabric.ts.
    const args = parseRunArgs(["--distributed", "--project", home, ...(network ? ["--network", network] : []), "--cpus", String(cpus),
      ...(memoryMiB === undefined ? [] : ["--memory-mib", String(memoryMiB)]), "--", "sh", "-c", "true"]);
    assert.equal(args.preset, "fleet");
    assert.equal(args.span, false);
    record.published = [];
    record.dispatched = [];
    fleetBoundary.views = views;
    fleetBoundary.jobs = [];
    const settled = await runFleet(args.request, undefined, undefined, {
      signal: t.signal, stdout() {}, stderr() {}, report() {},
    }, { home, mounts: [], deadlineMs: 60_000, project: args.project, target: undefined, distributed: args.distributed, stdin: false,
      ...(members && { members }), ...(needs && { needs }),
      job: { id: "direct-selection", update() {}, exited() { assert.fail("No member may run"); } } }).then(
      status => ({ status }), error => ({ error }));
    assert.deepEqual(fleetBoundary.jobs, [], "no fleet job is scheduled outside the Span");
    return { ...settled, published: record.published, dispatched: record.dispatched };
  };
})();

const directMember = (letter, name, patch = {}) => {
  const id = "SHA256:" + letter.repeat(64);
  return { state: "ready",
    capabilities: { ...providerCapabilities, id, name, architecture: "arm64", backends: [providerCapabilities.backends[0], nativeBackend],
      unavailable: [], directNetworking: true, limits: { ...providerCapabilities.limits, maxGuestMemoryMiB: 16384 }, ...patch },
    offer: { ...offer, provider: id, freeCores: 12, freeSlots: 4, freeMemoryMiB: 32768, freeGuestBudgetMiB: 32768 } };
};
const nativeDirect = directMember("a", "alpha");
const wasmDirectOnly = directMember("b", "beta", { nativeNetworkRefusal: "The installed helper has no direct networking support" });
const secondNativeDirect = directMember("c", "gamma");
const ids = (...views) => views.map(view => view.capabilities.id);

test("run --distributed with a 4096 MiB direct guest publishes no project and dispatches no member when only one peer can run it", async t => {
  // beta consents to direct networking, but its native launcher cannot provide it and a Wasm guest takes at most 2048 MiB.
  const { error, published, dispatched } = await distributedRun(t, [wasmDirectOnly, nativeDirect], { memoryMiB: 4096 });
  assert.ok(error, "the run must be refused before it starts");
  assert.ok(error instanceof UsageError, error.stack);
  assert.match(error.message, /--distributed needs two ready providers/);
  assert.match(error.message, /1 of 2 qualify/);
  assert.match(error.message, /beta cannot admit it/);
  assert.deepEqual(published, [], "the project is not published to any provider");
  assert.deepEqual(dispatched, [], "no Span member is prepared or dispatched");
});

test("run --distributed with a 4096 MiB direct guest selects, publishes to and dispatches only peers with native direct networking", async t => {
  const { error, published, dispatched } = await distributedRun(t, [wasmDirectOnly, secondNativeDirect, nativeDirect], { memoryMiB: 4096 });
  assert.equal(error?.dispatchRecorded, true, error?.stack);
  assert.deepEqual(published, [ids(nativeDirect, secondNativeDirect)]);
  assert.deepEqual(dispatched, [ids(nativeDirect, secondNativeDirect)]);
});

test("run --distributed keeps a Wasm-sized direct guest eligible on a peer that falls back to Wasm", async t => {
  const { error, published, dispatched } = await distributedRun(t, [wasmDirectOnly, nativeDirect], { memoryMiB: 2048 });
  assert.equal(error?.dispatchRecorded, true, error?.stack);
  assert.deepEqual(published, [ids(nativeDirect, wasmDirectOnly)]);
  assert.deepEqual(dispatched, [ids(nativeDirect, wasmDirectOnly)]);
});

test("run --distributed refuses explicit native-only direct guests on a peer without native direct networking before publication", async t => {
  const native = { terms: ["native"], backend: "native-vm" };
  const required = await distributedRun(t, [wasmDirectOnly, nativeDirect], { memoryMiB: 2048, needs: native });
  assert.ok(required.error instanceof UsageError, required.error?.stack);
  assert.match(required.error.message, /--distributed needs two ready providers/);
  const listed = await distributedRun(t, [wasmDirectOnly, nativeDirect], { memoryMiB: 2048, needs: native, members: ["alpha", "beta"] });
  assert.ok(listed.error instanceof UsageError, listed.error?.stack);
  assert.match(listed.error.message, /beta: The installed helper has no direct networking support/);
  // A 4096 MiB direct guest is native-only by size. An explicit Span list needs every listed provider to run it.
  const sized = await distributedRun(t, [wasmDirectOnly, nativeDirect], { memoryMiB: 4096, members: ["alpha", "beta"] });
  assert.ok(sized.error instanceof UsageError, sized.error?.stack);
  assert.match(sized.error.message, /beta/);
  for (const run of [required, listed, sized]) {
    assert.deepEqual(run.published, []);
    assert.deepEqual(run.dispatched, []);
  }
});

// An explicit rootless Span list with no --memory-mib sends every member the smallest member limit, capped at the Wasm
// maximum. The preflight must judge each member at that common size, not at its own limit.
const smallBudget = directMember("d", "small", { backends: [providerCapabilities.backends[0]],
  limits: { ...providerCapabilities.limits, maxGuestMemoryMiB: 96 } });
const diskRefused = directMember("e", "big", { nativeAdmissionRefusal: "Work disks need ext4 or XFS on Linux" });

test("run --distributed with an explicit list and no memory size judges members at the common 96 MiB guest", async t => {
  // small has a 96 MiB budget, so every member gets 96 MiB. big boots that in Wasm and never needs its refused work disk.
  assert.equal(spanGuest({ command: ["sh"], size: {} }, [diskRefused, smallBudget]).size.memoryMiB, 96);
  const { error, published, dispatched } = await distributedRun(t, [diskRefused, smallBudget], { network: undefined, members: ["big", "small"] });
  assert.equal(error?.dispatchRecorded, true, error?.stack);
  assert.deepEqual(published, [ids(diskRefused, smallBudget)]);
  assert.deepEqual(dispatched, [ids(diskRefused, smallBudget)]);
  // An explicit size keeps the per-member check: a 2048 MiB guest would boot native on big, which cannot make its disk.
  const sized = await distributedRun(t, [diskRefused, smallBudget], { network: undefined, members: ["big", "small"], memoryMiB: 2048 });
  assert.ok(sized.error instanceof UsageError, sized.error?.stack);
  assert.match(sized.error.message, /small allows at most 96 MiB per guest/);
  assert.match(sized.error.message, /big: Work disks need ext4 or XFS on Linux/);
  assert.deepEqual(sized.published, []);
  assert.deepEqual(sized.dispatched, []);
});

test("run --distributed refuses an explicit list whose CPU count cannot fit the common Wasm size before publication", async t => {
  // narrow boots its 160 MiB share natively. wide runs only Wasm, and 160 MiB leaves room for 14 vCPUs of CPU state.
  const cores = { ...providerCapabilities.limits, cores: 16 };
  const narrow = directMember("f", "narrow", { limits: { ...cores, maxGuestMemoryMiB: 160 } });
  const wide = directMember("g", "wide", { backends: [providerCapabilities.backends[0]], limits: { ...cores, maxGuestMemoryMiB: 16384 } });
  const { error, published, dispatched } = await distributedRun(t, [narrow, wide], { network: undefined, members: ["narrow", "wide"], cpus: 16 });
  assert.ok(error instanceof UsageError, error?.stack);
  assert.match(error.message, /wide runs this Span member in Wasm\. A 16-vCPU Wasm guest .* 160 MiB leaves room for at most 14 vCPUs/);
  assert.doesNotMatch(error.message, /narrow/);
  assert.deepEqual(published, []);
  assert.deepEqual(dispatched, []);
});

test("a rooted Span list with no memory size keeps judging each member at its own default", () => {
  // A rooted member uses its provider default, so big still needs its native work disk.
  assert.throws(() => assertMembersBoot([diskRefused, smallBudget], {}, "native-vm", undefined, true),
    error => error instanceof UsageError && /big: Work disks need ext4 or XFS on Linux/.test(error.message));
});
