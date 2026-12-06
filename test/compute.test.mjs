import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import { runCommand } from "@fabric/guest/run";
import { createJobServer } from "@fabric/provider/job-server";
import { providerFixture, events } from "./provider-fixture.mjs";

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

test("an enrolled job server authenticates and streams a typed guest receipt", { timeout: 10000 }, async t => {
  const provider = await providerFixture(t, { host: { name: "here", cores: 8, kernel: { cpuLimit: 2 } },
    limits: { maxCpus: 8, heartbeatMs: 20 }, startGuest: async (_job, { onEvent }) => {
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
  const unauthorized = await provider.submit({}, { headers: { authorization: "Bearer invalid" } });
  assert.equal(unauthorized.status, 401);
  assert.equal((await unauthorized.json()).status, "refused");
  const tooWide = await provider.submit({ cpus: 99 });
  assert.equal(tooWide.status, 400);
  assert.equal((await tooWide.json()).status, "refused");
  assert.equal(provider.server.active.size, 0);
  assert.equal(provider.server.freeCores(), 2);
});

test("a typed guest outcome preserves termination by signal", async t => {
  const provider = await providerFixture(t, { startGuest: () => ({ exitCode: null, signal: 9, stdout: "", stderr: "" }) });
  const result = (await events(await provider.submit())).at(-1);
  assert.equal(result.status, "killed");
  assert.equal(result.signal, "9");
});

test("an enrolled provider exposes CORS headers only for allowed origins", async t => {
  const provider = await providerFixture(t, { allowOrigins: ["http://app.test"] });
  const path = `/v1/guest-jobs/${provider.key.id}/11111111-2222-4333-8444-555555555555`;
  const allowed = await provider.request(path, { method: "OPTIONS", headers: { origin: "http://app.test" } });
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers.get("access-control-allow-origin"), "http://app.test");
  assert.match(allowed.headers.get("access-control-allow-headers"), /authorization/);
  const other = await provider.request(path, { method: "OPTIONS", headers: { origin: "http://evil.test" } });
  assert.equal(other.headers.get("access-control-allow-origin"), null);
});

test("cancelling an enrolled guest frees its slot and failures produce a typed lost outcome", { timeout: 10000 }, async t => {
  let aborted;
  const provider = await providerFixture(t, { limits: { concurrency: 1 }, startGuest: (job, { signal }) => {
    if (job.command === "unavailable") throw new Error("the selected backend is unavailable");
    return new Promise((_, reject) => signal.addEventListener("abort", () => { aborted = signal.reason; reject(signal.reason); }, { once: true }));
  } });
  const response = await provider.submit();
  const streamed = events(response);
  const [id] = provider.server.active.keys();
  const busy = await provider.submit({ command: "second" });
  assert.equal(busy.status, 429);
  await busy.json();
  assert.equal(provider.server.freeCores(), 0);
  assert.equal((await provider.request(`/v1/guest-jobs/${provider.key.id}/${id}`, { method: "DELETE" })).status, 204);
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
  await refused.json();
});

test("provider accepts only the current contract endpoints and rejects unsupported job fields", async t => {
  const provider = await providerFixture(t, { startGuest: () => assert.fail("invalid request reached execution") });
  for (const body of [{ hosts: 2 }, { peers: [] }, { reserve: [] }, { policy: {} }, { poolDefaults: true }, { memoryMiB: 63 }]) {
    const response = await provider.submit(body);
    assert.equal(response.status, 400);
    assert.equal((await response.json()).status, "refused");
  }
  const id = "11111111-2222-4333-8444-555555555555";
  for (const [method, path] of [["POST", "/v1/runs"], ["DELETE", `/v1/runs/${id}`],
    ["GET", "/v1/capabilities"], ["GET", "/v1/advert"], ["POST", "/v1/leases"]]) {
    const response = await provider.request(path, { method });
    assert.equal(response.status, 404);
    assert.equal((await response.json()).error.name, "NotFound");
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

