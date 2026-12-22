import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { tar } from "../../../test/root-tar.mjs";
import { nativeBackend, offer, providerCapabilities } from "../../contract/test/fixtures.ts";
import { UsageError } from "../src/usage.ts";
import { unixSocketUnavailable } from "./support/unix-socket.ts";

const boundary = new URL("./support/span-resources-pool.mjs", import.meta.url).href;
const { fixture } = await import(boundary);
let spanCommand, openSpan, EnrolledProviderPool, PeerJobClient;
test.before(async t => {
  const buildDir = await mkdtemp(join(tmpdir(), "fsr-build-"));
  t.after(() => rm(buildDir, { recursive: true, force: true }));
  for (const [platform, text] of [["linux-arm64", "test agent"], ["linux-amd64", "AMD64 test agent"]]) {
    await mkdir(join(buildDir, "span", platform), { recursive: true });
    await writeFile(join(buildDir, "span", platform, "fabric-span"), text);
  }
  const env = t.mock.property(process, "env", { ...process.env, UNKERNEL_BUILD_DIR: buildDir });
  const hooks = registerHooks({ resolve(specifier, context, next) {
    if (context.parentURL?.endsWith("/client/src/provider-pool.ts") &&
        ["./file-grants.ts", "./guest-root-upload.ts"].includes(specifier)) return { url: boundary, shortCircuit: true };
    return context.parentURL?.endsWith("/cli/src/fleet.ts") && specifier === "./enrollment.ts"
      ? { url: boundary, shortCircuit: true } : next(specifier, context);
  } });
  try {
    ({ spanCommand } = await import("../src/span.ts"));
    ({ openSpan } = await import("../src/span-open.ts"));
    ({ EnrolledProviderPool } = await import("@fabric/client/provider-pool"));
    ({ PeerJobClient } = await import("@fabric/client/peer-jobs"));
  } finally { hooks.deregister(); env.mock.restore(); }
});

function provider(name, digit, limits, resources) {
  const id = `SHA256:${digit.repeat(64)}`;
  return { state: "ready", capabilities: { ...providerCapabilities, id, name, backends: [nativeBackend], directNetworking: true,
    limits: { ...providerCapabilities.limits, ...limits } }, offer: { ...offer, provider: id, ...resources } };
}

const small = provider("small", "1", { cores: 8, maxGuestMemoryMiB: 8192 },
  { freeCores: 12, freeMemoryMiB: 12_288, freeGuestBudgetMiB: 16_384 });
const large = provider("large", "2", { cores: 32, maxGuestMemoryMiB: 65_536 },
  { freeCores: 22, freeMemoryMiB: 49_152, freeGuestBudgetMiB: 57_344 });
const selected = ["--provider", "large", "--provider", "small", "--origin", "small"];
const run = (...flags) => spanCommand([...flags, ...selected, "--", "true"], () => assert.fail("unexpected help"));

function stubPool(t, views) {
  const schedule = t.mock.fn(async () => [{ outcome: { status: "refused", reason: { kind: "no-fit", providers: [] } } }]);
  fixture.pool = { self: small.capabilities, registry: { async refresh() {}, list: () => views }, schedule };
  return schedule;
}

async function refuses(flags, message) {
  await assert.rejects(run("--max-resources", ...flags), error => {
    assert.ok(error instanceof UsageError);
    assert.match(error.message, message);
    return true;
  });
}

async function spanHome(t) {
  const home = await mkdtemp(join(tmpdir(), "fsr-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  t.mock.property(process, "env", { ...process.env, FABRIC_HOME: home });
  const server = createServer(async (request, response) => {
    if (request.method === "DELETE") return response.end(JSON.stringify({ removed: true }));
    const body = await Array.fromAsync(request);
    const { name, directory, mode, allow } = JSON.parse(Buffer.concat(body).toString());
    response.end(JSON.stringify({ name, directory, mode, allow: { kind: "providers", ids: allow }, exporter: small.capabilities.id }) + "\n");
  });
  server.listen(join(home, "control.sock"));
  await once(server, "listening");
  t.after(() => server[Symbol.asyncDispose]());
  const root = join(home, "root.tar");
  await writeFile(root, tar([{ path: "file", data: "test root" }]));
  return { home, root };
}

test("Span submits each provider's maximum native size and keeps fixed sizes uniform", { skip: unixSocketUnavailable }, async t => {
  const { home, root } = await spanHome(t);
  await using report = await open(join(home, "report"), "w");
  const x86 = provider("x86", "3", {}, {});
  x86.capabilities.architecture = "amd64";
  const blocked = provider("blocked", "4", {}, {});
  blocked.capabilities.nativeAdmissionRefusal = "Work disk is full";
  const busy = provider("busy", "5", {}, { freeSlots: 0 });
  const schedule = stubPool(t, [small, large, x86, blocked, busy]);
  for (const [members, flags, sizes] of [
    [[], ["--max-resources", "--backend", "native-vm"], [[8, 8192], [22, 49_152]]],
    [selected, ["--max-resources", "--backend", "native-vm"], [[8, 8192], [22, 49_152]]],
    [selected, ["--max-resources", "--root", root], [[8, 8192], [22, 49_152]]],
    [selected, ["--backend", "native-vm", "--cpus", "4", "--memory-mib", "4096"], [[4, 4096], [4, 4096]]],
    // The origin's own size also lets the others exceed what its provider could boot.
    [selected, ["--backend", "native-vm", "--cpus", "20", "--memory-mib", "40960", "--origin-cpus", "2", "--origin-memory-mib", "2048"], [[2, 2048], [20, 40_960]]],
  ]) {
    schedule.mock.resetCalls();
    assert.equal(await spanCommand([...members, ...flags, "--network", "direct", "--report-fd", String(report.fd), "--", "true"],
      () => assert.fail("unexpected help")), 1);
    const jobs = schedule.mock.calls.flatMap(({ arguments: [guests] }) => guests);
    assert.equal(jobs.length, 2);
    assert.deepEqual(new Map(jobs.map(job => [job.where.id, [job.cpus, job.memoryMiB]])),
      new Map([[small.capabilities.id, sizes[0]], [large.capabilities.id, sizes[1]]]));
    for (const job of jobs) {
      assert.equal(job.backend, "native-vm");
      assert.equal(job.network, "direct");
      assert.equal(Boolean(job.root), flags.includes("--root"));
    }
  }
});

test("Span refuses an origin size it cannot apply", { skip: unixSocketUnavailable }, async t => {
  await spanHome(t);
  const schedule = stubPool(t, [small, large]);
  for (const [flags, message] of [
    [["--max-resources", "--origin", "small", "--origin-cpus", "2"], /do not go with --max-resources/],
    [["--origin-cpus", "2"], /need --origin/],
    [["--origin", "small", "--origin-cpus", "0"], /--origin-cpus needs a whole number/],
    [["--origin", "small", "--origin-cpus", "9", "--cpus", "2"], /small allows at most 8 vCPUs/],
    [["--origin", "small", "--origin-cpus", "2", "--cpus", "33"], /large allows at most 32 vCPUs/],
  ]) {
    await assert.rejects(spanCommand(["--backend", "native-vm", ...flags, "--", "true"], () => assert.fail("unexpected help")),
      error => error instanceof UsageError && message.test(error.message), flags.join(" "));
  }
  assert.equal(schedule.mock.callCount(), 0);
});

test("--platform picks one instruction set for every member and the matching agent", { skip: unixSocketUnavailable }, async t => {
  const { home, root } = await spanHome(t);
  await using report = await open(join(home, "report"), "w");
  const x86 = provider("x86", "3", { cores: 112, maxGuestMemoryMiB: 32_768 }, { freeCores: 100, freeMemoryMiB: 90_112, freeGuestBudgetMiB: 90_112 });
  x86.capabilities.architecture = "amd64";
  const spare = provider("spare", "4", {}, {});
  spare.capabilities.architecture = "amd64";
  const rooted = [small, large, x86, spare].map(view => ({ ...view, offer: { ...view.offer, roots: { cached: [], stagingBytes: 1 << 30 } } }));
  const [arm, bigArm, x64, otherX64] = rooted;
  const start = (...flags) => spanCommand([...flags, "--report-fd", String(report.fd), "--", "true"], () => assert.fail("unexpected help"));
  const jobs = schedule => schedule.mock.calls.flatMap(({ arguments: [guests] }) => guests);
  const agentBytes = job => Number(job.args.at(-3));

  let schedule = stubPool(t, [arm, x64, bigArm]);
  await start("--max-resources", "--root", root, "--platform", "linux/amd64");
  const [job, ...others] = jobs(schedule);
  assert.deepEqual(others, []);
  // The x86-64 guest kernel brings at most 64 vCPUs online, so the member reserves no more.
  assert.deepEqual([job.where.id, job.cpus, job.memoryMiB, job.backend, job.architecture], [x86.capabilities.id, 64, 32_768, "native-vm", "amd64"]);
  assert.equal(agentBytes(job), "AMD64 test agent".length);

  // Without a platform a mixed fleet keeps running ARM64 members, and never both.
  schedule = stubPool(t, [arm, x64, bigArm]);
  await start("--max-resources", "--root", root);
  assert.deepEqual(new Set(jobs(schedule).map(job => job.where.id)), new Set([small.capabilities.id, large.capabilities.id]));
  for (const job of jobs(schedule)) assert.deepEqual([job.architecture, agentBytes(job)], ["arm64", "test agent".length]);

  // A fleet of one instruction set needs no platform.
  schedule = stubPool(t, [x64]);
  await start("--max-resources", "--root", root);
  assert.deepEqual(jobs(schedule).map(job => [job.where.id, job.architecture]), [[x86.capabilities.id, "amd64"]]);

  schedule = stubPool(t, [arm, x64, otherX64]);
  for (const [flags, message] of [
    [["--provider", "small", "--provider", "x86", "--platform", "linux/amd64"], /small cannot boot a linux\/amd64 native VM guest/],
    [["--provider", "small", "--provider", "x86"], /x86 cannot boot a linux\/arm64 native VM guest/],
  ]) await assert.rejects(start("--root", root, ...flags), error => error instanceof UsageError && message.test(error.message));
  schedule = stubPool(t, [arm, bigArm]);
  await assert.rejects(start("--max-resources", "--root", root, "--platform", "linux/amd64"), /No Fabric providers are ready/);
  assert.equal(schedule.mock.callCount(), 0);
});

test("--max-resources requires native execution and excludes fixed size flags", async t => {
  const schedule = stubPool(t, [small, large]);
  for (const flags of [[], ["--backend", "wasm"]]) {
    await refuses(flags, /needs --backend native-vm/);
  }
  for (const flags of [["--cpus", "4"], ["--memory-mib", "4096"]]) {
    await refuses(["--backend", "native-vm", ...flags], /without --cpus or --memory-mib/);
  }
  assert.equal(schedule.mock.callCount(), 0);
});

test("--max-resources refuses the whole span if a selected provider cannot supply its guest", async t => {
  const native = ["--backend", "native-vm"];
  for (const [capabilities, resources, flags, message] of [
    [{}, { freeSlots: 0 }, native, /small has no free guest slot/],
    [{}, { freeCores: 0 }, native, /small needs at least one free core/],
    [{}, { freeMemoryMiB: 64 }, native, /small.*128 MiB/],
    [{}, { freeGuestBudgetMiB: undefined }, native, /small.*available guest RAM/],
    [{ backends: providerCapabilities.backends }, {}, ["--image", "fixture:latest"], /small cannot boot a linux\/arm64 native VM guest/],
    [{ directNetworking: undefined }, {}, [...native, "--network", "direct"], /small does not advertise direct networking/],
    [{ nativeNetworkRefusal: "Fixture native network refusal" }, {}, [...native, "--network", "direct"], /small: Fixture native network refusal/],
  ]) {
    const schedule = stubPool(t, [large, { ...small, capabilities: { ...small.capabilities, ...capabilities }, offer: { ...small.offer, ...resources } }]);
    await refuses(flags, message);
    assert.equal(schedule.mock.callCount(), 0);
  }
});

// Keep the CLI, pool queue and Span cancellation path real. Only the provider calls are scripted.
async function contention(t) {
  const { home, root } = await spanHome(t);
  const views = structuredClone([small, large]);
  for (const view of views) view.offer.roots = { cached: [], stagingBytes: 1 << 30 };
  const registry = {
    async refresh() {},
    list: () => views,
    target: id => ({ id, url: "https://provider.invalid" }),
  };
  fixture.pool = new EnrolledProviderPool(registry, { async grant() { return "grant"; } }, {}, small.capabilities);
  fixture.stage = async () => ({ status: "ready" });
  fixture.submit = async () => assert.fail("unexpected submission");
  const jobs = [];
  t.mock.method(PeerJobClient.prototype, "runGuest", async (target, _grant, job, signal, event, { span, onRefused }) => {
    jobs.push(job);
    return fixture.submit(target.id, signal, event, span, onRefused);
  });
  const launch = async (name, flags, members = selected) => {
    const path = join(home, name);
    await using report = await open(path, "w");
    const code = await spanCommand([...members, "--max-resources", ...flags, "--report-fd", String(report.fd), "--", "true"],
      () => assert.fail("unexpected help"));
    assert.equal(code, 1);
    return readFile(path, "utf8");
  };
  return { home, views, jobs, registry, launch, root };
}

test("--max-resources waits for every root and sizes from the final offers within the original limits", { skip: unixSocketUnavailable }, async t => {
  const { views, jobs, registry, launch, root } = await contention(t);
  // Selection saw 8 GiB. Placement after local archive preparation sees only 4 GiB.
  registry.refresh = async options => {
    if (options) views[0].offer.freeGuestBudgetMiB = 4096;
  };
  const staged = Promise.withResolvers();
  const release = Promise.withResolvers();
  const staging = new Set();
  fixture.stage = async id => {
    staging.add(id);
    if (staging.size === 2) staged.resolve();
    if (id === small.capabilities.id) await release.promise;
    return { status: "ready" };
  };
  fixture.submit = async id => ({ status: "unknown", provider: id, reason: "stop after dispatch" });
  const done = launch("report", ["--root", root]);
  await Promise.race([staged.promise, done.then(report => assert.fail(report))]);
  await new Promise(resolve => setImmediate(resolve));
  const early = jobs.length;
  registry.refresh = async () => {
    Object.assign(views[0].offer, { freeCores: 3, freeGuestBudgetMiB: 3072 });
    Object.assign(views[1].offer, { freeCores: 30, freeMemoryMiB: 11_468 });
  };
  release.resolve();
  assert.match(await done, /stop after dispatch/);
  assert.equal(early, 0);
  assert.deepEqual(jobs.map(job => [job.where.id, job.cpus, job.memoryMiB]).sort(),
    [[small.capabilities.id, 3, 3072], [large.capabilities.id, 22, 11_468]]);
});

test("--max-resources resizes a refused member after another member has been admitted", { skip: unixSocketUnavailable }, async t => {
  const { jobs, launch, views, root } = await contention(t);
  const admitted = Promise.withResolvers();
  const rootStages = new Set();
  fixture.stage = async id => {
    assert.ok(!rootStages.has(id), "resizing reuses the prepared root");
    rootStages.add(id);
    return { status: "ready" };
  };
  let smallAttempts = 0;
  fixture.submit = async (id, signal, event, _span, onRefused) => {
    if (id === large.capabilities.id) {
      await event({ type: "accepted" });
      views[1].offer.freeSlots = 0;
      admitted.resolve();
      if (!signal.aborted) await once(signal, "abort");
      return { status: "lost", provider: id, reason: "cancelled" };
    }
    await admitted.promise;
    if (++smallAttempts <= 2) {
      const priorOffer = smallAttempts === 1 ? 8192 : 7800;
      views[0].offer.freeMemoryMiB = smallAttempts === 1 ? 7800 : 7400;
      const why = `This guest needs ${priorOffer} MiB of live headroom`;
      onRefused({ status: 429, name: "Busy", message: why, host: "small" });
      return { status: "refused", reason: { kind: "no-fit", providers: [{ name: "small", why }] } };
    }
    return { status: "lost", provider: id, reason: "stop after resized dispatch" };
  };
  assert.match(await launch("report", ["--root", root]), /stop after resized dispatch/);
  assert.equal(rootStages.size, 2);
  assert.deepEqual(jobs.filter(job => job.where.id === small.capabilities.id).map(job => [job.cpus, job.memoryMiB]),
    [[8, 8192], [8, 7800], [8, 7400]]);
  assert.equal(jobs.filter(job => job.where.id === large.capabilities.id).length, 1);
});

test("competing Spans using --max-resources release their accepted guests after a partial refusal", { skip: unixSocketUnavailable }, async t => {
  const { jobs, launch } = await contention(t);
  const held = new Map();
  const released = [];
  const both = Promise.withResolvers();
  const admitted = new Set();
  fixture.submit = async (id, signal, event, span, onRefused) => {
    const run = span.jobs[0].job;
    if (!held.has(run)) held.set(run, held.size ? large.capabilities.id : small.capabilities.id);
    if (held.get(run) === id) {
      await event({ type: "accepted" });
      admitted.add(id);
      if (admitted.size === 2) both.resolve();
      if (!signal.aborted) await once(signal, "abort");
      released.push(id);
      return { status: "lost", provider: id, reason: "cancelled" };
    }
    await both.promise;
    if (jobs.length > 4) return { status: "unknown", provider: id, reason: "unexpected retry" };
    onRefused({ status: 429, name: "Busy", message: "busy with competing Span", host: id });
    return { status: "refused", reason: { kind: "no-fit", providers: [{ name: id, why: "busy with competing Span" }] } };
  };
  const reports = await Promise.all(["first", "second"].map(name => launch(name, ["--backend", "native-vm"])));
  assert.equal(jobs.length, 4);
  assert.deepEqual(released.sort(), [small.capabilities.id, large.capabilities.id]);
  for (const report of reports) assert.match(report, /busy with competing Span/);
});

test("a selected member losing its last core during preparation prevents all guest submissions", { skip: unixSocketUnavailable }, async t => {
  const { jobs, launch, registry, views, root } = await contention(t);
  let prepared = 0;
  fixture.stage = async () => {
    if (++prepared === 2) registry.refresh = async () => { views[0].offer.freeCores = 0; };
    return { status: "ready" };
  };
  const report = await launch("report", ["--root", root]);
  assert.equal(jobs.length, 0);
  assert.match(report, /small needs at least one free core/);
});

test("failed root staging cancels the other member before admission", { skip: unixSocketUnavailable }, async t => {
  const { jobs, launch, root } = await contention(t);
  const ready = Promise.withResolvers();
  fixture.stage = async id => {
    if (id === large.capabilities.id) {
      ready.resolve();
      return { status: "ready" };
    }
    await ready.promise;
    return { status: "failed", reason: "root unavailable" };
  };
  assert.match(await launch("report", ["--root", root]), /root unavailable/);
  assert.equal(jobs.length, 0);
});

test("a lone --max-resources member can retry a confirmed refusal with a smaller live offer", { skip: unixSocketUnavailable }, async t => {
  const { jobs, launch, views } = await contention(t);
  fixture.submit = async id => {
    if (jobs.length === 1) {
      views[0].offer.freeMemoryMiB = 4096;
      return { status: "refused", reason: { kind: "no-fit", providers: [{ name: "small", why: "busy" }] } };
    }
    return { status: "lost", provider: id, reason: "lost after admission" };
  };
  assert.match(await launch("report", ["--backend", "native-vm"], ["--provider", "small"]), /lost after admission/);
  assert.deepEqual(jobs.map(job => job.memoryMiB), [8192, 4096]);
});

test("an available-resources session starts beside its workspace export unless the caller chooses", { skip: unixSocketUnavailable }, async t => {
  const { home, views } = await contention(t);
  let origins;
  fixture.submit = async (id, _signal, _event, span) => {
    origins.add(span.jobs[0].provider);
    return { status: "lost", provider: id, reason: "stop after dispatch" };
  };
  const start = async options => {
    origins = new Set();
    await assert.rejects(openSpan({ home, backend: "native-vm", agent: async () => new Uint8Array(1), signal: t.signal, ...options }), /stop after dispatch/);
    return [...origins];
  };
  const available = { resources: "available" };
  // The enrolled home belongs to small, which sorts after large.
  assert.deepEqual(await start(available), [small.capabilities.id]);
  assert.deepEqual(await start({ ...available, origin: "large" }), [large.capabilities.id]);
  assert.deepEqual(await start({ ...available, providers: ["large", "small"] }), [large.capabilities.id], "named providers keep the caller's order");
  assert.deepEqual(await start({ cpus: 1, memoryMiB: 256 }), [large.capabilities.id], "a fixed-size span keeps name order");
  views[0].offer.freeSlots = 0;
  assert.deepEqual(await start(available), [large.capabilities.id], "a full exporter is not a member");
});
