import "./private-home.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import test from "node:test";
import { runCommand } from "@fabric/guest/run";
import { createJobServer } from "@fabric/provider/job-server";
import { guestArchitecture } from "@fabric/contract";
import { providerFixture, events, wasmBackend } from "./provider-fixture.mjs";

const require = createRequire(import.meta.url);

// A stand-in guest that records its lifecycle.
function fakeBoot({ exec, fabric } = {}) {
  const calls = [];
  const boot = async options => {
    calls.push(["boot", options.cpus, options.memoryMiB]);
    return {
      memoryMiB: options.memoryMiB ?? 2048,
      spawn: async (command, args, { signal }) => {
        calls.push(["exec", command, ...args]);
        const result = exec ? await exec(signal, command, args) : { stdout: "ok\n", stderr: "", exitCode: 0, signal: null };
        const stream = text => new ReadableStream({
          start(controller) {
            if (text) controller.enqueue(new TextEncoder().encode(text));
            controller.close();
          },
        });
        return {
          stdin: new WritableStream(),
          stdout: stream(result.stdout), stderr: stream(result.stderr),
          ended: Promise.resolve(result.signal === null
            ? { type: "exit", code: result.exitCode } : { type: "signal", signal: result.signal }),
          close: async () => {},
        };
      },
      exec: async (command, args, { signal }) => {
        if (args[1]?.includes("/sys/devices/system/cpu/online")) {
          return { stdout: `0-${Math.min(options.cpus ?? 8, 3) - 1}\nMemTotal:        1800000 kB\n`, stderr: "", exitCode: 0, signal: null };
        }
        calls.push(["exec", command, ...args]);
        return exec ? exec(signal, command, args) : { stdout: "ok\n", stderr: "", exitCode: 0, signal: null };
      },
      stop: async () => { calls.push(["stop"]); },
      ...(fabric && { fabric }),
    };
  };
  return { boot, calls };
}

test("run() boots, runs, stops and reports where it ran", async () => {
  const { boot, calls } = fakeBoot();
  const events = [];
  const result = await runCommand(boot, "here", "echo", ["ok"], { cpus: 2, onEvent: event => events.push(event.type) });
  assert.equal(result.stdout, "ok\n");
  assert.deepEqual(result.placement.hosts, [{ name: "here", role: "local", cpus: [0, 1] }]);
  assert.deepEqual(result.placement.guest, { requestedCpus: 2, online: "0-1", onlineCpus: 2, kernelCpuLimit: undefined,
    memoryMiB: 2048, linuxMemTotalMiB: 1758, reservedMiB: 290 });
  assert.deepEqual(calls, [["boot", 2, undefined], ["exec", "echo", "ok"], ["stop"]]);
  assert.deepEqual(events, ["boot", "booted", "exec", "output", "stop"]);
  for (const key of ["bootMs", "execMs", "stopMs", "totalMs"]) assert.equal(typeof result.timing[key], "number");
});

test("run() reports fewer online CPUs than asked, and why", async () => {
  const { boot } = fakeBoot();
  const limited = await runCommand(boot, "here", "true", [], { cpus: 8 });
  assert.equal(limited.placement.guest.onlineCpus, 3);
  assert.equal(limited.placement.guest.limitedBy, "Linux brought 3 of 8 CPUs online");
  assert.deepEqual(limited.placement.hosts[0].cpus, [0, 2]);
  const everything = await runCommand(boot, "here", "true");
  assert.equal(everything.placement.guest.requestedCpus, "available");
});

test("run() releases the guest when the command fails or is aborted", async () => {
  const failing = fakeBoot({ exec: async () => { throw new Error("guest refused"); } });
  await assert.rejects(runCommand(failing.boot, "here", "x"), /guest refused/);
  assert.deepEqual(failing.calls.at(-1), ["stop"]);

  const controller = new AbortController();
  const hanging = fakeBoot({ exec: signal => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("ABORTED")))) });
  const running = runCommand(hanging.boot, "here", "sleep", ["60"], { signal: controller.signal });
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(running, { name: "AbortError" });
  assert.equal(hanging.calls.filter(([type]) => type === "stop").length, 1);

  const before = fakeBoot();
  await assert.rejects(runCommand(before.boot, "here", "true", [], { signal: AbortSignal.abort() }), { name: "AbortError" });
  assert.deepEqual(before.calls, []);
});

// The kernel the remote ships: built from third_party/unkernel by scripts/build-kernel.sh.
const subtreeKernel = new URL("../build/unkernel.wasm", import.meta.url);

test("run() on a real local guest", { skip: !existsSync(subtreeKernel) && "build/unkernel.wasm is not built" }, async () => {
  // The same createKernel call the Node remote's boot() makes.
  const { createKernel } = await import("unkernel");
  const kernel = new Uint8Array(await readFile(subtreeKernel));
  const boot = ({ cpus, memoryMiB, signal }) => createKernel({ kernel, worker: true, cpus, memoryMiB, signal });
  const result = await runCommand(boot, "test-host", "sh", ["-c", "grep -c processor /proc/cpuinfo"], { cpus: 2 });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout.trim(), "2");
  assert.equal(result.placement.hosts[0].name, "test-host");
});

test("a job server requires enrolled membership, TLS and a provider identity", () => {
  assert.throws(() => createJobServer({}), /membership and TLS/);
  assert.throws(() => createJobServer({ membership: {}, tls: {} }), /provider/i);
});

test("TLS root uploads allow the configured builder lifetime", async t => {
  const { server } = await providerFixture(t, { roots: { offer: () => [] }, limits: { maxSeconds: 1800 } });
  assert.equal(server.requestTimeout, 1_800_000);
});

test("an enrolled job server authenticates and streams a typed guest receipt on a peer session", { timeout: 10000 }, async t => {
  const provider = await providerFixture(t, { host: { name: "here", cores: 8, kernel: { cpuLimit: 2 } },
    limits: { maxCpus: 8 }, startGuest: async (_job, { onEvent }) => {
      onEvent({ type: "booted" });
      await new Promise(resolve => setTimeout(resolve, 50));
      return {};
    } });
  const response = await provider.submit({ command: "hello", cpus: undefined });
  assert.equal(response.status, 200);
  const streamed = await events(response);
  assert.deepEqual(streamed.slice(0, -1).map(event => event.type), ["accepted", "booted", "stopped"]);
  const result = streamed.at(-1);
  assert.equal(result.status, "done");
  assert.equal(result.stdout, "hello");
  assert.equal(result.receipt.provider.id, provider.key.id);
  assert.equal(result.receipt.placement.onlineCpus, 2);
  assert.equal(result.receipt.decided.provider, "first-fit");
  const unauthorized = await provider.submit({}, { grant: "i".repeat(43) });
  assert.equal(unauthorized.status, 401);
  assert.ok(unauthorized.refusal);
  const tooWide = await provider.submit({ cpus: 99 });
  assert.equal(tooWide.status, 400);
  assert.ok(tooWide.refusal);
  assert.equal(provider.server.active.size, 0);
  assert.equal(provider.server.freeCores(), 2);
});

test("a typed guest outcome preserves termination by signal", async t => {
  const provider = await providerFixture(t, { startGuest: () => ({ exitCode: null, signal: 9, stdout: "", stderr: "" }) });
  const result = (await events(await provider.submit())).at(-1);
  assert.equal(result.status, "killed");
  assert.equal(result.signal, "9");
});

test("cancelling an enrolled guest frees its slot and failures produce a typed lost outcome", { timeout: 10000 }, async t => {
  let aborted;
  const provider = await providerFixture(t, { limits: { concurrency: 1 }, startGuest: (job, { signal }) => {
    if (job.command === "unavailable") throw new Error("the selected backend is unavailable");
    return new Promise((_, reject) => signal.addEventListener("abort", () => { aborted = signal.reason; reject(signal.reason); }, { once: true }));
  } });
  const response = await provider.submit({}, { settle: true });
  const streamed = events(response);
  const busy = await provider.submit({ command: "second" });
  assert.equal(busy.status, 429);
  assert.equal(provider.server.freeCores(), 0);
  response.cancel(new Error("cancelled by the test"));
  assert.equal((await streamed).at(-1).status, "lost");
  assert.equal(aborted.name, "AbortError");
  assert.equal(provider.server.active.size, 0);
  const failed = (await events(await provider.submit({ command: "unavailable" }))).at(-1);
  assert.equal(failed.status, "lost");
  assert.match(failed.reason, /selected backend is unavailable/);
});

test("provider shutdown cancels a running guest and closes admission", { timeout: 10000 }, async t => {
  const provider = await providerFixture(t, { startGuest: (_job, { signal }) =>
    new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })) });
  const response = await provider.submit();
  const streamed = events(response);
  provider.server.cancelJobs();
  const result = (await streamed).at(-1);
  assert.equal(result.status, "lost");
  assert.match(result.reason, /Provider is shutting down/);
  assert.equal(provider.server.active.size, 0);
  const refused = await provider.submit();
  assert.equal(refused.status, 429);
});

test("provider refuses unknown job fields, invalid values and unknown routes", async t => {
  const provider = await providerFixture(t, { startGuest: () => assert.fail("invalid request reached execution") });
  for (const body of [{ unknown: 1 }, { memoryMiB: 63 }]) {
    const response = await provider.submit(body);
    assert.equal(response.status, 400);
    assert.ok(response.refusal);
  }
  for (const method of ["GET", "POST"]) {
    const response = await provider.request("/v1/unknown", { method });
    assert.equal(response.status, 404);
    assert.equal((await response.json()).error.name, "NotFound");
  }
});

test("a provider refuses a guest job for another instruction set before it starts", async t => {
  const native = { kind: "native-vm", cost: "native", hypervisor: "kvm", nativeLinuxImage: "b".repeat(64) };
  const provider = await providerFixture(t, { guestBackends: [wasmBackend, native],
    startGuest: () => assert.fail("a job for another instruction set reached execution") });
  const own = guestArchitecture(process.arch), other = own === "arm64" ? "amd64" : "arm64";
  const refused = await provider.submit({ architecture: other });
  assert.equal(refused.status, 400);
  assert.match(refused.refusal.message, new RegExp(`runs linux/${own} guests and the job needs linux/${other}`));
});

test("a hand-built pinned direct guest is refused before reservation, work-disk allocation or boot", async t => {
  const native = { kind: "native-vm", cost: "native", hypervisor: "kvm", nativeLinuxImage: "b".repeat(64) };
  const started = [];
  let allocations = 0, memoryReads = 0;
  const provider = await providerFixture(t, { guestBackends: [wasmBackend, native],
    workDisks: { allocate() { allocations++; throw Error("unexpected work disk"); } },
    readAvailableMemoryMiB() { memoryReads++; return 65_536; },
    startGuest(job) { started.push(job.network); return {}; },
  });
  const where = { kind: "provider", id: provider.key.id };
  const refused = await provider.submit({ where, backend: "native-vm", network: "direct" });
  assert.equal(refused.status, 403);
  assert.equal(refused.refusal.name, "DirectGuestNetworkDisabled");
  assert.match(refused.refusal.message, /--allow-guest-network/);
  assert.equal(provider.server.active.size, 0);
  assert.equal(memoryReads, 0);
  assert.equal(allocations, 0);
  assert.deepEqual(started, []);

  const isolated = (await events(await provider.submit({ where, backend: "wasm", network: "isolated" }))).at(-1);
  assert.equal(isolated.status, "done", JSON.stringify(isolated));
  assert.equal(isolated.receipt.network, "isolated");
  assert.deepEqual(started, ["isolated"]);
});

/** A provider that opts in to direct networking, with a native VM whose launcher may lack it, and counters for every step past refusal. */
async function forcedWasmProvider(t, { nativeDirectNetwork = false, guestBackends } = {}) {
  const native = { kind: "native-vm", cost: "native", hypervisor: "kvm", nativeLinuxImage: "b".repeat(64) };
  const directory = await mkdtemp(join(tmpdir(), "fabric-forced-wasm-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const started = [], disks = [];
  let memoryReads = 0;
  const provider = await providerFixture(t, { guestBackends: guestBackends ?? [wasmBackend, native],
    allowGuestNetwork: true, nativeDirectNetwork, nativeDirectNetworkReason: "The fixture launcher has no direct networking",
    limits: { maxCpus: 16, maxMemoryMiB: 8192, memoryBudgetMiB: 8192, concurrency: 2 },
    workDisks: { async allocate() {
      const disk = { path: join(directory, `${randomUUID()}.img`), bytes: 4096, filesystem: { madeBy: "host", uuid: randomUUID() } };
      await writeFile(disk.path, Buffer.alloc(4096));
      disks.push(disk);
      return disk;
    } },
    readAvailableMemoryMiB() { memoryReads++; return 65_536; },
    startGuest(job) {
      started.push({ cpus: job.cpus, memoryMiB: job.memoryMiB, network: job.network, workDisk: job.workDisk !== undefined });
      return {};
    },
  });
  return { provider, started, disks, memoryReads: () => memoryReads };
}

test("an unpinned direct guest forced to Wasm is refused for Wasm limits before reservation, work-disk allocation or boot", async t => {
  const { provider, started, disks, memoryReads } = await forcedWasmProvider(t);
  const cases = [
    [{ cpus: 1, memoryMiB: 4096 }, /A wasm guest takes at most 2048 MiB and this job asked for 4096 MiB/],
    [{ cpus: 12, memoryMiB: 128 }, /A 12-vCPU Wasm guest needs 108 MiB for CPU state alone.*128 MiB leaves room for at most 10 vCPUs/],
  ];
  for (const [size, message] of cases) {
    const refused = await provider.submit({ ...size, network: "direct" });
    assert.equal(refused.status, 400, `admitted or refused as ${refused.status}: ${JSON.stringify(refused.refusal)}`);
    assert.match(refused.refusal.message, message);
    assert.match(refused.refusal.message, /The fixture launcher has no direct networking/);
  }
  assert.equal(provider.server.active.size, 0);
  assert.equal(provider.server.reservedMemoryMiB(), 0);
  assert.equal(provider.server.freeCores(), 16);
  assert.equal(memoryReads(), 0);
  assert.deepEqual(disks, []);
  assert.deepEqual(started, []);
});

test("an unpinned guest on a Wasm-only provider is refused for Wasm limits before reservation or boot", async t => {
  const { provider, started, disks, memoryReads } = await forcedWasmProvider(t, { guestBackends: [wasmBackend] });
  for (const [size, message] of [[{ cpus: 1, memoryMiB: 4096 }, /at most 2048 MiB/], [{ cpus: 12, memoryMiB: 128 }, /at most 10 vCPUs/]]) {
    for (const network of ["isolated", "direct"]) {
      const refused = await provider.submit({ ...size, network });
      assert.equal(refused.status, 400, `admitted or refused as ${refused.status}: ${JSON.stringify(refused.refusal)}`);
      assert.match(refused.refusal.message, message);
    }
  }
  assert.equal(provider.server.active.size, 0);
  assert.equal(provider.server.reservedMemoryMiB(), 0);
  assert.equal(memoryReads(), 0);
  assert.deepEqual(disks, []);
  assert.deepEqual(started, []);
});

test("a direct guest within Wasm limits falls back to Wasm, and a native-capable job of any size still runs natively", async t => {
  const fallback = await forcedWasmProvider(t);
  const fits = (await events(await fallback.provider.submit({ cpus: 2, memoryMiB: 2048, network: "direct" }))).at(-1);
  assert.equal(fits.status, "done", JSON.stringify(fits));
  assert.equal(fits.receipt.network, "direct");
  assert.deepEqual(fallback.started, [{ cpus: 2, memoryMiB: 2048, network: "direct", workDisk: false }]);
  assert.deepEqual(fallback.disks, []);

  const isolated = (await events(await fallback.provider.submit({ cpus: 12, memoryMiB: 4096, network: "isolated" }))).at(-1);
  assert.equal(isolated.status, "done", JSON.stringify(isolated));
  assert.deepEqual(fallback.started.at(-1), { cpus: 12, memoryMiB: 4096, network: "isolated", workDisk: true });
  assert.equal(fallback.disks.length, 1);

  const capable = await forcedWasmProvider(t, { nativeDirectNetwork: true });
  for (const size of [{ cpus: 1, memoryMiB: 4096 }, { cpus: 12, memoryMiB: 128 }]) {
    const outcome = (await events(await capable.provider.submit({ ...size, network: "direct" }))).at(-1);
    assert.equal(outcome.status, "done", JSON.stringify(outcome));
    assert.equal(outcome.receipt.network, "direct");
  }
  assert.deepEqual(capable.started, [
    { cpus: 1, memoryMiB: 4096, network: "direct", workDisk: true },
    { cpus: 12, memoryMiB: 128, network: "direct", workDisk: true },
  ]);
  assert.equal(capable.disks.length, 2);
  assert.equal(capable.provider.server.active.size, 0);
  assert.equal(capable.provider.server.reservedMemoryMiB(), 0);
});

test("a guest pinned to native-vm below the native minimum is refused before reservation, work-disk allocation or boot", async t => {
  // The fleet pool now refuses this job before dispatch, so only a hand-built submission reaches the provider's own rule.
  const { provider, started, disks, memoryReads } = await forcedWasmProvider(t, { nativeDirectNetwork: true });
  const refused = await provider.submit({ backend: "native-vm", memoryMiB: 64 });
  assert.equal(refused.status, 400, `admitted or refused as ${refused.status}: ${JSON.stringify(refused.refusal)}`);
  assert.match(refused.refusal.message, /A native-vm guest needs at least 128 MiB and this job asked for 64 MiB\. Use the wasm backend/);
  assert.equal(provider.server.active.size, 0);
  assert.equal(provider.server.reservedMemoryMiB(), 0);
  assert.equal(memoryReads(), 0);
  assert.deepEqual(disks, []);
  assert.deepEqual(started, []);
});

test("the peer guest client reports an isolated or unmarked receipt for a direct request as lost", async t => {
  const provider = await providerFixture(t);
  const client = provider.client();
  const submit = client.submit.bind(client);
  let network;
  t.mock.method(client, "submit", (target, start, options) => submit(target, {
    ...start, job: { ...start.job, network },
  }, options));
  for (network of [undefined, "isolated"]) {
    const result = await client.runGuest(provider.address, provider.token,
      { isolation: "guest", where: { kind: "provider", id: provider.key.id }, command: "work", network: "direct" },
      t.signal, () => {}, { id: randomUUID(), grants: [] });
    assert.deepEqual(result, { status: "lost", provider: provider.key.id, reason: "Guest receipt does not match the submission" });
  }
});

test("provider deadline returns a terminal outcome after releasing its CPU and RAM reservation", { timeout: 10000 }, async t => {
  const provider = await providerFixture(t, { limits: { maxSeconds: 0.05 }, startGuest: (job, { signal }) => job.command === "sleep"
    ? new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })) : {} });
  const outcome = (await events(await provider.submit({ command: "sleep" }))).at(-1);
  assert.equal(outcome.status, "lost");
  assert.match(outcome.reason, /Job exceeded 0.05 s/);
  assert.equal(provider.server.active.size, 0);
  assert.equal(provider.server.freeCores(), 8);
  assert.equal(provider.server.reservedMemoryMiB(), 0);
  assert.equal((await events(await provider.submit())).at(-1).status, "done");
});

test("a provider's deadline stands still while the host has a guest paused", { timeout: 10_000 }, async t => {
  const stopped = signal => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  const provider = await providerFixture(t, { limits: { maxSeconds: 0.5 }, startGuest: async (job, { signal, onEvent }) => {
    await onEvent({ type: "paused" });
    await Promise.race([stopped(signal), new Promise(resolve => setTimeout(resolve, 1_000))]);
    await onEvent({ type: "resumed" });
    if (job.command === "overruns") await stopped(signal);
    return {};
  } });
  assert.equal((await events(await provider.submit({ command: "finishes" }))).at(-1).status, "done");
  assert.equal((await events(await provider.submit({ command: "overruns" }))).at(-1).status, "lost");
});

// The provider queued a stopped job's outcome behind an output record its submitter had not acknowledged, so a live
// submitter whose output callback was still running never received the outcome.
test("a job stopped at its deadline reaches a submitter still holding its output", { timeout: 20_000 }, async t => {
  const provider = await providerFixture(t, { limits: { maxSeconds: 60 }, startGuest: async (_job, { signal, onEvent }) => {
    await onEvent({ type: "output", stream: "stdout", data: Buffer.from("first") });
    await onEvent({ type: "output", stream: "stderr", data: Buffer.from("second") });
    await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  } });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const holding = Promise.withResolvers();
  const ended = provider.client().submit(provider.address, { kind: "guest", id: randomUUID(), grant: provider.token, mountGrants: [],
    job: { isolation: "guest", where: { kind: "any" }, command: "work", cpus: 1, memoryMiB: 512 } }, { signal: t.signal, onEvent(event) {
    if (event.type !== "output") return;
    holding.resolve();
    return new Promise(() => {});
  } });
  await holding.promise;
  t.mock.timers.tick(60_000);
  const { outcome } = await ended;
  assert.equal(outcome?.status, "lost");
  assert.match(outcome.reason, /Job exceeded 60 s/);
  assert.match(outcome.reason, /had not taken 5 bytes of stdout and 6 bytes of stderr/);
  assert.equal(provider.server.active.size, 0);
});

test("kernel CPU limits come from the bundle, and Linux CPU lists are counted", async () => {
  const { countCpuList, kernelCpuLimit, parseGuestProbe } = await import("@fabric/guest/kernel-info");
  const stock = new Uint8Array(await readFile(require.resolve("unkernel/unkernel.wasm")));
  assert.equal(kernelCpuLimit(stock), 16);
  // A module whose only section is unkernel.smp-cpus = 256.
  const name = new TextEncoder().encode("unkernel.smp-cpus");
  const payload = [name.length, ...name, 0, 1, 0, 0];
  const marked = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 0, payload.length, ...payload]);
  assert.equal(kernelCpuLimit(marked), 256);
  assert.equal(kernelCpuLimit(new WebAssembly.Module(marked)), 256);
  assert.equal(kernelCpuLimit(new URL("http://x/unkernel.wasm")), undefined);
  assert.equal(countCpuList("0-19"), 20);
  assert.equal(countCpuList("0,2-3\n"), 3);
  assert.deepEqual(parseGuestProbe("0-39\nMemTotal:        3984000 kB\n"), { online: "0-39", onlineCpus: 40, linuxMemTotalMiB: 3891 });
});


test("a guest job's submitter learns of admission before its first event, so cancelling on acceptance loses an admitted job", { timeout: 10000 }, async t => {
  const provider = await providerFixture(t, { startGuest: (_job, { signal }) =>
    new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })) });
  const client = provider.client();
  const order = [];
  const controller = new AbortController();
  const id = randomUUID();
  const result = await client.submit(provider.address, { kind: "guest", id, grant: provider.token,
    job: { isolation: "guest", where: { kind: "any" }, command: "work", cpus: 1, memoryMiB: 512 }, mountGrants: [] }, {
    signal: controller.signal, onAdmitted: () => order.push("admitted"),
    onEvent: event => { order.push(event.type); if (event.type === "accepted") controller.abort(); } });
  assert.deepEqual(result, { cancelled: true });
  assert.deepEqual(order.slice(0, 2), ["admitted", "accepted"]);
  while (provider.server.active.size) {
    t.signal.throwIfAborted();
    await new Promise(resolve => setImmediate(resolve));
  }
});

test("a guest job too large for one frame is refused before it is sent", async t => {
  let started = 0;
  const provider = await providerFixture(t, { startGuest: () => { started++; return {}; } });
  const outcome = await provider.client().runGuest(provider.address, provider.token,
    { isolation: "guest", where: { kind: "any" }, command: "work", args: Array.from({ length: 20 }, () => "a".repeat(60_000)), memoryMiB: 512 },
    AbortSignal.timeout(10_000), () => {}, { id: randomUUID(), grants: [] });
  assert.equal(outcome.status, "refused");
  assert.match(outcome.reason.providers[0].why, /at most 1 MiB/);
  assert.equal(started, 0);
});

test("two submissions on one stream admit at most one job", { timeout: 10000, skip: process.platform === "win32" }, async t => {
  // Workspace preparation resolves paths on disk, so both submissions are in flight before either is admitted.
  const directory = await mkdtemp(join(tmpdir(), "fabric-stream-claim-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const provider = await providerFixture(t, { workspaces: { project: directory }, startGuest: null, guestBackends: [] });
  const session = await provider.client().sessions.connect(provider.address, AbortSignal.timeout(5000));
  const body = id => Buffer.from(JSON.stringify({ kind: "workspace", id, grant: provider.token, mountGrants: [],
    job: { isolation: "process", where: { kind: "workspace", cwd: "/workspace/project" }, command: "/bin/sh",
      args: ["-c", "echo started >> starts; exec sleep 30"] } }));
  await Promise.allSettled([randomUUID(), randomUUID()].map(id =>
    session.frames.exchange({ operation: 24, stream: 1, handle: 0, body: body(id) }, AbortSignal.timeout(5000))));
  assert.ok(provider.server.active.size <= 1, `${provider.server.active.size} jobs hold one stream`);
  // A second start on a claimed stream closes the session, which stops whatever was admitted.
  assert.ok(session.frames.signal.aborted);
  for (let turn = 0; provider.server.active.size; turn++) await new Promise(resolve => setTimeout(resolve, 10));
  const started = await readFile(join(directory, "starts"), "utf8").catch(() => "");
  assert.ok(started.split("\n").filter(Boolean).length <= 1, `processes started: ${started.split("\n").filter(Boolean).length}`);
});

test("provider outcomes preserve adapter truncation and any additional capture truncation", async t => {
  for (const signal of [null, "SIGTERM"]) await t.test(signal ?? "normal exit", async t => {
    const provider = await providerFixture(t, { startGuest: () => ({
      stdout: "already capped", stderr: "e".repeat(1_048_577),
      truncated: { stdout: true, stderr: false }, signal,
    }) });
    const streamed = await events(await provider.submit());
    const result = streamed.at(-1);
    assert.equal(result.status, signal ? "killed" : "done");
    assert.equal(result.stdout, "already capped");
    assert.equal(result.stderr.length, 1_048_576);
    assert.deepEqual(result.truncated, { stdout: true, stderr: true });
  });
});

test("guest receipts carry filesystem totals only for mounted jobs", async t => {
  const id = randomUUID();
  const provider = await providerFixture(t, { startGuest: job => ({
    filesystem: job.mounts?.length ? { readBytes: 12, writeBytes: 7 } : { readBytes: 99, writeBytes: 99 },
  }) });
  const unmounted = (await events(await provider.submit())).at(-1);
  assert.equal(unmounted.status, "done");
  assert.equal("filesystem" in unmounted.receipt, false);

  const grant = {
    export: "fixtures", mode: "ro", job: id, exporter: provider.key.id, url: provider.url,
    token: "token", expiresAt: Date.now() + 60_000,
  };
  const mounts = [{ export: "fixtures", at: "/work", mode: "ro" }];
  const mounted = (await events(await provider.submit({ mounts }, { id, mountGrants: [grant] }))).at(-1);
  assert.equal(mounted.status, "done");
  assert.deepEqual(mounted.receipt.filesystem, { readBytes: 12, writeBytes: 7 });

  const zeroProvider = await providerFixture(t, { startGuest: () => ({ filesystem: { readBytes: 0, writeBytes: 0 } }) });
  const zeroId = randomUUID();
  const zeroGrant = { ...grant, job: zeroId, exporter: zeroProvider.key.id, url: zeroProvider.url };
  const zero = (await events(await zeroProvider.submit({ mounts }, { id: zeroId, mountGrants: [zeroGrant] }))).at(-1);
  assert.equal(zero.status, "done");
  assert.deepEqual(zero.receipt.filesystem, { readBytes: 0, writeBytes: 0 });

  const unavailableProvider = await providerFixture(t, { startGuest: () => ({}) });
  const unavailableId = randomUUID();
  const unavailableGrant = { ...grant, job: unavailableId, exporter: unavailableProvider.key.id, url: unavailableProvider.url };
  const unavailable = (await events(await unavailableProvider.submit({ mounts }, { id: unavailableId, mountGrants: [unavailableGrant] }))).at(-1);
  assert.equal(unavailable.status, "done");
  assert.equal("filesystem" in unavailable.receipt, false);
});
