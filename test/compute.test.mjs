import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import { connect } from "@fabric/client/connect";
import { FabricUnavailableError } from "@fabric/client/errors";
import { runCommand } from "@fabric/guest/run";
import { createComputeServer, validateJob } from "@fabric/provider/provider-http";

const require = createRequire(import.meta.url);

// A stand-in guest that records its lifecycle.
function fakeBoot({ exec, fabric } = {}) {
  const calls = [];
  const boot = async options => {
    calls.push(["boot", options.cpus, options.memoryMiB]);
    return {
      memoryMiB: options.memoryMiB ?? 2048,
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
  assert.deepEqual(events, ["boot", "booted", "exec", "stop"]);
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

test("run() names both hosts and the negotiated transport of a fabric guest", async () => {
  const { runCommand } = await import("../lab/federation/fabric/run.mjs");
  const fabric = { hosts: { primary: "a", secondary: "b" }, cpus: { primary: [0, 1], secondary: [2, 3] },
    transport: { kind: "rdma", reason: "both offered" }, policy: { ownership: "off" },
    stats: async () => ({ primary: { sent: 1 }, secondary: { sent: 2 } }), receipts: [{ channel: "paging", sent: 9 }] };
  const { boot } = fakeBoot({ fabric });
  const result = await runCommand(boot, "a", "true", [], { cpus: 4, fabric: {} });
  assert.deepEqual(result.placement.hosts, [{ name: "a", role: "primary", cpus: [0, 1] }, { name: "b", role: "secondary", cpus: [2, 3] }]);
  assert.deepEqual(result.placement.transport, { kind: "rdma", reason: "both offered" });
  assert.deepEqual(result.fabric.stats, { primary: { sent: 1 }, secondary: { sent: 2 } });
  assert.equal(result.fabric.beforeExec, undefined);
  fabric.policy.measurePhases = true;
  let ran = false;
  fabric.stats = async () => ({ primary: { sent: ran ? 9 : 2 } });
  const profiled = fakeBoot({ fabric, exec: async () => { ran = true; return { exitCode: 0 }; } });
  const phases = await runCommand(profiled.boot, "a", "true", [], { cpus: 4, fabric: {} });
  assert.equal(phases.fabric.beforeExec.primary.sent, 2);
  assert.equal(phases.fabric.stats.primary.sent, 9);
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

const token = "t".repeat(32);

async function provider(options = {}) {
  const server = createComputeServer({ token, capabilities: async () => ({ host: "test" }),
    startJob: async (job, { onEvent }) => {
      onEvent({ type: "booted" });
      // Outlast two heartbeats; the client must absorb them.
      await new Promise(resolve => setTimeout(resolve, 50));
      return { stdout: job.command, exitCode: 0 };
    },
    ...options, limits: { heartbeatMs: 20, ...options.limits } });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, url: `http://127.0.0.1:${server.address().port}`, close: () => server[Symbol.asyncDispose]() };
}

test("validateJob enforces the provider's limits", () => {
  const limits = { maxCpus: 4, maxMemoryMiB: 1024 };
  assert.equal(validateJob({ command: "x" }, limits).cpus, undefined);
  assert.equal(validateJob({ command: "x" }, limits).memoryMiB, 1024);
  assert.throws(() => validateJob({ command: "x", cpus: 5 }, limits), /cpus must be 1 to 4/);
  assert.throws(() => validateJob({ command: "x", memoryMiB: 2048 }, limits), /memoryMiB/);
  assert.throws(() => validateJob({ command: "x", args: [1] }, limits), /args must be strings/);
  assert.throws(() => validateJob({ command: "" }, limits), /command/);
});

test("an execution provider authenticates and streams one job with its execution plan", async t => {
  const kernel = { digest: `sha256:${"a".repeat(64)}`, cpuLimit: 2 };
  const { url, close } = await provider({ host: { name: "here", cores: 8, kernel },
    limits: { maxCpus: 8, hostCores: 8, kernelCpuLimit: 2 } });
  t.after(close);
  const events = [];
  const result = await connect(url, { token }).run("hello", [], { onEvent: event => events.push(event) });
  assert.equal(result.stdout, "hello");
  assert.match(result.provider.id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(events.map(event => event.type), ["accepted", "plan", "booted"]);
  assert.deepEqual(events[1].plan.providers, [{ provider: url, host: "here", cpus: 2 }]);
  assert.match(events[1].plan.reason, /kernel brings up at most 2 CPUs/);
  await assert.rejects(connect(url, { token: "x".repeat(32) }).run("hello"), { name: "Unauthorized", status: 401 });
  await assert.rejects(connect(url, { token }).run("hello", [], { cpus: 99 }), { name: "BadRequest", status: 400 });
  assert.deepEqual(await connect(url, { token }).capabilities(), { host: "test", limits: { maxCpus: 8, maxMemoryMiB: 2048,
    concurrency: 1, maxSeconds: 3600, heartbeatMs: 20, hostCores: 8, kernelCpuLimit: 2 }, active: 0, freeCores: 2 });
  assert.deepEqual(await connect(url, { token }).advert(), { api: 1, host: "here", platform: process.platform, cores: 8,
    maxGuestCpus: 2, freeCores: 2, maxGuestMemoryMiB: 2048, kernel, active: 0 });
  await assert.rejects(connect("http://127.0.0.1:9", { token }).run("x"), { name: "ProviderUnreachable" });
});

test("the compute client preserves an outcome that ended by guest signal", async t => {
  const { url, close } = await provider({
    startJob: () => ({ exitCode: null, signal: 9, stdout: "", stderr: "" }),
  });
  t.after(close);
  const result = await connect(url, { token }).run("signal");
  assert.equal(result.exitCode, null);
  assert.equal(result.signal, 9);
});

test("an execution provider answers CORS preflight only for allowed origins", async t => {
  const { url, close } = await provider({ allowOrigins: ["http://app.test"] });
  t.after(close);
  const allowed = await fetch(`${url}/v1/runs`, { method: "OPTIONS", headers: { origin: "http://app.test" } });
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers.get("access-control-allow-origin"), "http://app.test");
  assert.match(allowed.headers.get("access-control-allow-headers"), /authorization/);
  const other = await fetch(`${url}/v1/runs`, { method: "OPTIONS", headers: { origin: "http://evil.test" } });
  assert.equal(other.headers.get("access-control-allow-origin"), null);
});

test("cancelling a provider job aborts it and frees the slot; job errors keep their type", async t => {
  let aborted;
  const { url, server, close } = await provider({
    startJob: (job, { signal }) => {
      if (job.command === "unavailable") throw new FabricUnavailableError("rdma", "no port");
      return new Promise((_, reject) => signal.addEventListener("abort", () => { aborted = signal.reason; reject(signal.reason); }));
    },
  });
  t.after(close);
  const client = connect(url, { token });
  const controller = new AbortController();
  const running = client.run("sleep", [], { signal: controller.signal });
  await new Promise(resolve => setTimeout(resolve, 100));
  await assert.rejects(client.run("second"), { name: "Busy", status: 429 });
  assert.equal((await client.capabilities()).freeCores, 0);
  controller.abort();
  await assert.rejects(running, { name: "AbortError" });
  for (let i = 0; i < 50 && server.active.size; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(aborted?.name, "AbortError");
  assert.equal(server.active.size, 0);
  await assert.rejects(client.run("unavailable"), error => error instanceof FabricUnavailableError && error.capability === "rdma");
});

test("provider shutdown cancels a running guest and closes admission", async t => {
  const started = Promise.withResolvers();
  const { url, server, close } = await provider({
    startJob: (_job, { signal }) => {
      started.resolve();
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    },
  });
  t.after(close);
  const client = connect(url, { token });
  const running = client.run("sleep");
  await started.promise;
  server.cancelJobs();
  await assert.rejects(running, /Provider is shutting down/);
  assert.equal(server.active.size, 0);
  await assert.rejects(client.run("new"), { status: 429 });
});

test("provider rejects a wider job and returns 404 for retired endpoints", async t => {
  const { url, close } = await provider({ startJob: () => assert.fail("invalid request reached execution") });
  t.after(close);
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  for (const body of [{ hosts: 2 }, { peers: [] }, { reserve: [] }, { policy: {} }, { poolDefaults: true }]) {
    const response = await fetch(`${url}/v1/runs`, {
      method: "POST", headers, body: JSON.stringify({ command: "true", ...body }),
    });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.name, "BadRequest");
  }
  const id = "11111111-2222-4333-8444-555555555555";
  for (const [method, path] of [["POST", "/v1/leases"], ["DELETE", `/v1/leases/${id}`], ["POST", `/v1/runs/${id}/members`]]) {
    const response = await fetch(url + path, { method, headers });
    assert.equal(response.status, 404);
    assert.equal((await response.json()).error.name, "NotFound");
  }
});

test("provider timeout emits a terminal error after releasing its CPU grant", async t => {
  const { url, close } = await provider({ limits: { maxSeconds: 0.05 },
    startJob: (job, { signal }) => job.command === "sleep"
      ? new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))
      : { exitCode: 0 },
  });
  t.after(close);
  const client = connect(url, { token });
  await assert.rejects(client.run("sleep"), { name: "TimeoutError", message: "Job exceeded 0.05 s" });
  const offer = await client.advert();
  assert.equal(offer.active, 0);
  assert.equal(offer.freeCores, 4);
  assert.equal((await client.run("true")).exitCode, 0);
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

test("fixed placement returns kernel wake-up counters without a calibration model", async () => {
  const { runCommand } = await import("../lab/federation/fabric/run.mjs");
  const fabric = { hosts: { primary: "a", secondary: "b" }, cpus: { primary: [0, 0], secondary: [1, 1] },
    policy: { placement: "residency" }, transport: { kind: "tls" }, stats: async () => ({}) };
  const { boot } = fakeBoot({ fabric, exec: (_signal, cmd, args) => ({ exitCode: 0,
    stdout: cmd === "cat" && args[0] === "/proc/kwmove" ? "residency_samples 12 residency_redirects 3" : "ok" }) });
  const result = await runCommand(boot, "a", "echo", [], { cpus: 2, fabric: {} });
  assert.deepEqual(result.fabric.placement, { kwmove: { residency_samples: 12, residency_redirects: 3 } });
});
