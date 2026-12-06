import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { buffer } from "node:stream/consumers";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { connect } from "../federation/fabric/client.mjs";
import { FabricUnavailableError } from "../federation/fabric/errors.mjs";
import { runCommand } from "../federation/fabric/run.mjs";
import { createComputeServer, planPlacement, validateJob } from "../federation/fabric/provider-http.mjs";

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

test("run() closes membership once when execution succeeds, fails or is aborted", async () => {
  for (const outcome of ["success", "failure", "abort"]) {
    const controller = new AbortController();
    const started = Promise.withResolvers();
    let closed = 0;
    const { boot, calls } = fakeBoot({ exec: async signal => {
      started.resolve();
      if (outcome === "failure") throw new Error("command failed");
      if (outcome === "abort") await delay(60_000, undefined, { signal });
      return { exitCode: 0, stdout: "ok" };
    } });
    const running = runCommand(boot, "here", "test", [], { signal: controller.signal,
      onVm: () => async () => { closed++; } });
    await started.promise;
    if (outcome === "abort") controller.abort(new Error("run cancelled"));
    if (outcome === "success") await running;
    else await assert.rejects(running, outcome === "abort" ? /run cancelled/ : /command failed/);
    assert.equal(closed, 1, outcome);
    assert.equal(calls.filter(([type]) => type === "stop").length, 1, outcome);
  }
});

test("a failed command stops the guest while waiting for pending membership to close", { timeout: 1000 }, async () => {
  const stopped = Promise.withResolvers();
  const { boot } = fakeBoot({ exec: async () => { throw new Error("command failed"); } });
  await assert.rejects(runCommand(async options => {
    const vm = await boot(options);
    vm.stop = async () => stopped.resolve();
    return vm;
  }, "here", "test", [], { onVm: () => () => stopped.promise }), /command failed/);
});

test("the browser reader fallback cancels a response after a result, error or malformed event", async () => {
  for (const event of ['{"type":"result","result":{"exitCode":0}}\n',
    '{"type":"error","error":{"name":"GuestError","message":"guest failed"}}\n', 'invalid JSON\n']) {
    let cancelled = 0;
    const stream = new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode(event)); },
      cancel() { cancelled++; },
    });
    const client = connect("https://provider.test", { token: "test", fetch: async () => ({
      ok: true, body: { getReader: () => stream.getReader() },
    }) });
    const run = client.run("test");
    if (event.includes('"type":"result"')) assert.equal((await run).exitCode, 0);
    else await assert.rejects(run, event.startsWith("invalid") ? SyntaxError : { name: "GuestError" });
    assert.equal(cancelled, 1);
    assert.equal(stream.locked, false);
  }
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
  server.listen(options.port ?? 0, "127.0.0.1");
  await once(server, "listening");
  return { server, url: `http://127.0.0.1:${server.address().port}`, close: () => server[Symbol.asyncDispose]() };
}

test("validateJob enforces the provider's limits", () => {
  const limits = { maxCpus: 4, maxMemoryMiB: 1024 };
  assert.equal(validateJob({ command: "x", hosts: 2 }, limits).cpus, undefined);
  assert.equal(validateJob({ command: "x" }, limits).memoryMiB, 1024);
  assert.equal(validateJob({ command: "x" }, limits).hosts, "auto");
  assert.throws(() => validateJob({ command: "x", cpus: 5 }, limits), /cpus must be 1 to 4/);
  assert.throws(() => validateJob({ command: "x", memoryMiB: 2048 }, limits), /memoryMiB/);
  assert.throws(() => validateJob({ command: "x", args: [1] }, limits), /args must be strings/);
  assert.throws(() => validateJob({ command: "x", hosts: 0 }, limits), /hosts must be a positive integer/);
  assert.throws(() => validateJob({ command: "" }, limits), /command/);
});

test("placement picks one host whenever the guest fits and explains a two-host guest first", () => {
  const peer = { provider: "http://peer.test" };
  const twoHosts = { maxCpus: 40, oneHostCpus: 20, maxMemoryMiB: 4096, hostName: "a", trustedPeers: [peer.provider] };
  const job = (cpus, hosts = "auto", peers = [peer]) => ({ cpus, memoryMiB: 512, hosts, peers });
  const small = planPlacement(job(4), twoHosts);
  assert.equal(small.hosts, 1);
  assert.match(small.reason, /4 vCPUs and 512 MiB fit on a \(20 cores\)/);
  assert.equal(small.advisory, undefined);
  const large = planPlacement(job(24), twoHosts);
  assert.equal(large.hosts, 2);
  assert.match(large.reason, /do not fit on a/);
  assert.match(large.advisory, /39 to 48 times as long/);
  // An explicit request is honoured, with a note when one host would do.
  const everything = planPlacement(job(undefined), twoHosts);
  assert.equal(everything.hosts, 1);
  assert.match(everything.reason, /all 20 cores of a/);
  assert.equal(planPlacement(job(undefined, 2), twoHosts).advisory, undefined);
  const stockKernel = planPlacement(job(undefined), { ...twoHosts, oneHostCpus: 16, hostCores: 20, kernelCpuLimit: 16 });
  assert.match(stockKernel.reason, /gets 16 cores of a.*at most 16 CPUs, so it uses 16 of the host's 20 cores/);
  const asked = planPlacement(job(4, 2), twoHosts);
  assert.equal(asked.hosts, 2);
  assert.match(asked.advisory, /would fit on a alone/);
  assert.throws(() => planPlacement(job(24, 1), twoHosts), { status: 400 });
  assert.throws(() => planPlacement(job(24, "auto", []), twoHosts),
    error => error.status === 400 && error.error.name === "PeerRequired" && /24 vCPUs and 512 MiB do not fit/.test(error.message));
  assert.throws(() => planPlacement(job(4, 2, []), twoHosts),
    error => error.status === 400 && error.error.name === "PeerRequired");
  assert.throws(() => planPlacement(job(4, 2), { ...twoHosts, trustedPeers: [] }),
    error => error.status === 403 && error.error.name === "PeerNotTrusted");
  assert.throws(() => planPlacement(job(4, 2, [peer, { provider: "http://third.test" }]), twoHosts),
    error => error.status === 400 && error.error.name === "PeerRequired");
});

test("an execution provider authenticates, streams results and reports unavailable hosts", async t => {
  const { url, close } = await provider();
  t.after(close);
  const events = [];
  const result = await connect(url, { token }).run("hello", [], { onEvent: event => events.push(event.type) });
  assert.equal(result.stdout, "hello");
  assert.match(result.provider.id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(events, ["accepted", "plan", "booted"]);
  await assert.rejects(connect(url, { token: "x".repeat(32) }).run("hello"), { name: "Unauthorized", status: 401 });
  await assert.rejects(connect(url, { token }).run("hello", [], { hosts: 2 }),
    { name: "PeerRequired", status: 400 });
  await assert.rejects(connect(url, { token }).run("hello", [], { cpus: 99 }), { name: "BadRequest", status: 400 });
  assert.deepEqual(await connect(url, { token }).capabilities(), { host: "test", limits: { maxCpus: 4, maxMemoryMiB: 2048,
    concurrency: 1, maxSeconds: 3600, hosts: 1, heartbeatMs: 20 }, active: 0, freeCores: 4 });
  await assert.rejects(connect("http://127.0.0.1:9", { token }).run("x"), { name: "ProviderUnreachable" });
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

const peerKey = Buffer.alloc(32, 7);
const kernel = { digest: `sha256:${"a".repeat(64)}`, cpuLimit: 6 };

async function portForProvider() {
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const { port } = socket.address();
  await socket[Symbol.asyncDispose]();
  return port;
}

function postRun(url, body, signal) {
  return fetch(`${url}/v1/runs`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ command: "test", ...body }), signal });
}

async function advert(url) {
  const response = await fetch(`${url}/v1/advert`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(response.status, 200);
  return response.json();
}

async function assertError(response, status, name) {
  assert.equal(response.status, status);
  assert.equal((await response.json()).error.name, name);
}

test("providers authenticate leases and release their slot on expiry, DELETE and primary cancellation", async t => {
  const port = await portForProvider();
  const primary = `http://127.0.0.1:${port}`;
  const caps = { userfaultfd: { available: true } };
  const coordination = { host: "127.0.0.1", port: 7000 };
  const secondary = await provider({ peerKey, trustedPeers: [primary], coordination: () => coordination,
    host: { name: "secondary", platform: "test", cores: 4, kernel, capabilities: caps } });
  t.after(secondary.close);

  const attempts = [{ kind: "rdma", control: "skipped", paging: "skipped" }, { kind: "tls", control: "ok", paging: "ok" }];
  const serving = await provider({ port, peerKey, trustedPeers: [secondary.url],
    host: { name: "primary", cores: 4, kernel, capabilities: caps }, limits: { maxCpus: 6, oneHostCpus: 4 },
    startJob: (job, { signal }) => {
      if (job.command === "test") {
        assert.equal(job.cpus, 6);
        assert.equal(job.primaryCpus, 3);
        return { exitCode: 0, placement: { transport: { kind: "tls", attempts } } };
      }
      return delay(10_000, undefined, { signal });
    },
  });
  t.after(serving.close);

  const defaults = { role: "secondary", cpus: "available", memoryMiB: 128, kernelDigest: kernel.digest, policy: {}, primary, ttlMs: 10_000 };
  function lease(body = defaults, { key = peerKey, time = String(Date.now()), id } = {}) {
    const raw = id ? "" : JSON.stringify(body);
    const mac = createHmac("sha256", key).update(`${time}.${raw}`).digest("hex");
    return fetch(`${secondary.url}/v1/leases${id ? `/${id}` : ""}`, {
      method: id ? "DELETE" : "POST", body: id ? undefined : raw, headers: { authorization: `Peer ${mac}`, "x-fabric-time": time },
    });
  }

  assert.equal((await fetch(`${secondary.url}/v1/advert`)).status, 401);
  assert.deepEqual(await advert(secondary.url), { api: 1, memberGroups: true, peerCpuGrants: true, maxGuestCpus: 4, lz4: false, host: "secondary", platform: "test", cores: 4, freeCores: 4,
    maxGuestMemoryMiB: 2048, kernel, roles: ["primary", "secondary"], links: [], trustedPeers: [primary], active: 0 });
  await assertError(await lease(defaults, { key: Buffer.alloc(32) }), 401, "Unauthorized");
  await assertError(await lease(defaults, { time: String(Date.now() - 60_100) }), 401, "Unauthorized");
  await assertError(await lease({ ...defaults, primary: "http://unknown.test" }), 403, "PeerNotTrusted");
  await assertError(await lease({ ...defaults, cpus: 5 }), 422, "InsufficientCores");
  await assertError(await lease({ ...defaults, memoryMiB: 2049 }), 422, "InsufficientMemory");
  await assertError(await lease({ ...defaults, kernelDigest: "sha256:wrong" }), 412, "KernelMismatch");

  const granted = await lease({ ...defaults, cpus: 2 });
  assert.equal(granted.status, 201);
  const { lease: id, expiresAt, ...details } = await granted.json();
  assert.ok(expiresAt > Date.now());
  assert.deepEqual(details, { grant: { cpus: 2, memoryMiB: 128 }, host: "secondary", links: [], coordination });
  assert.equal((await advert(secondary.url)).freeCores, 0);
  await assertError(await lease(), 409, "Busy");
  await assertError(await postRun(secondary.url, {}), 429, "Busy");
  await assertError(await postRun(primary, { hosts: 2, peers: [{ provider: secondary.url }] }), 409, "Busy");
  assert.equal((await advert(primary)).active, 0);
  assert.equal((await lease(null, { id })).status, 204);
  assert.equal((await lease(null, { id })).status, 204);
  assert.equal((await advert(secondary.url)).freeCores, 4);

  const secondarySession = await lease();
  const { lease: joinedId } = await secondarySession.json();
  const joined = secondary.server.joinLease(joinedId);
  assert.ok(joined);
  assert.equal(secondary.server.joinLease(joinedId), undefined);
  assert.equal((await lease(null, { id: joinedId })).status, 204);
  assert.equal(joined.signal.aborted, true);
  assert.equal((await advert(secondary.url)).active, 1);
  joined.finish();
  joined.finish();
  assert.equal((await advert(secondary.url)).active, 0);

  const expiring = await lease({ ...defaults, ttlMs: 250 });
  assert.equal(expiring.status, 201);
  assert.deepEqual((await expiring.json()).grant, { cpus: 4, memoryMiB: 128 });
  assert.equal((await advert(secondary.url)).active, 1);
  for (let i = 0; i < 50 && (await advert(secondary.url)).active; i++) await delay(20);
  assert.equal((await advert(secondary.url)).active, 0);

  const peers = [{ provider: secondary.url }];
  const completed = await postRun(primary, { hosts: 2, peers });
  assert.equal(completed.status, 200);
  const [accepted, plan, result] = (await completed.text()).trim().split("\n").map(line => JSON.parse(line));
  assert.equal(accepted.type, "accepted");
  assert.equal(plan.type, "plan");
  const [first, second] = plan.plan.providers;
  assert.deepEqual(first, { provider: primary, host: "primary", role: "primary", cpus: 3 });
  assert.deepEqual(second, { provider: secondary.url, host: "secondary", role: "secondary", cpus: 3, lease: second.lease });
  assert.match(second.lease, /^[0-9a-f-]{36}$/);
  assert.deepEqual(result.result.placement.decision, { ...plan.plan, transport: { selected: "tls", attempts } });
  assert.equal((await advert(secondary.url)).active, 0);

  const controller = new AbortController();
  const running = await postRun(primary, { command: "wait", hosts: 2, cpus: 2, peers }, controller.signal);
  assert.equal(running.status, 200);
  assert.equal((await advert(secondary.url)).active, 1);
  controller.abort();
  for (let i = 0; i < 50 && ((await advert(primary)).active || (await advert(secondary.url)).active); i++) await delay(20);
  assert.equal((await advert(secondary.url)).active, 0);
  assert.equal((await advert(primary)).active, 0);
});

test("kernel CPU limits come from the bundle, and Linux CPU lists are counted", async () => {
  const { countCpuList, kernelCpuLimit, parseGuestProbe } = await import("../federation/fabric/kernel-info.mjs");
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

test("three provider admission releases an earlier grant when the last peer refuses", async t => {
  const port = await portForProvider();
  const primary = `http://127.0.0.1:${port}`;
  const host = { name: "member", cores: 3, kernel, capabilities: { coherentPaging: { available: true } } };
  const opts = { peerKey, trustedPeers: [primary], coordination: () => ({ host: "127.0.0.1", port: 7000 }), host };
  const a = await provider(opts);
  const b = await provider({ ...opts, host: { ...host, kernel: { ...kernel, digest: "different" } } });
  t.after(a.close); t.after(b.close);
  const root = await provider({ port, peerKey, host, trustedPeers: [a.url, b.url] });
  t.after(root.close);
  await assert.rejects(connect(primary, { token }).run("true", [], { cpus: 3, peers: [a.url, b.url] }), { status: 412 });
  for (const url of [primary, a.url, b.url]) assert.equal((await advert(url)).active, 0);
});

test("fixed peer CPU grants reach live leases on differently sized providers", async t => {
  const port = await portForProvider();
  const primary = `http://127.0.0.1:${port}`;
  const host = { kernel: { ...kernel, maxResidencyMembers: 3 }, capabilities: { coherentPaging: { available: true }, lz4: { available: true } } };
  const member = { peerKey, trustedPeers: [primary], coordination: () => ({ host: "127.0.0.1", port: 7000 }) };
  const wide = await provider({ ...member, host: { ...host, cores: 3 } });
  t.after(wide.close);
  const narrow = await provider({ ...member, host: { ...host, cores: 1 } });
  t.after(narrow.close);
  const leader = await provider({ port, peerKey, trustedPeers: [wide.url, narrow.url], host: { ...host, cores: 2 },
    limits: { maxCpus: 9 }, startJob: (job, { peers }) => ({
      exitCode: 0, placement: {}, primary: job.primaryCpus, total: job.cpus, grants: peers.map(p => p.grant.cpus), policy: job.policy,
    }) });
  t.after(leader.close);
  const api = connect(primary, { token });
  const info = await api.advert();
  assert.equal(info.maxGuestCpus, 6);
  assert.equal(info.freeCores, 2);
  assert.equal(info.peerCpuGrants, true);
  assert.equal(info.lz4, true);
  const peers = [{ url: wide.url, cpus: 3 }, narrow.url];
  const result = await api.run("true", [], { cpus: 6, peers });
  assert.deepEqual([result.primary, ...result.grants], [2, 3, 1]);
  assert.equal(result.total, 6);
  assert.deepEqual(result.placement.decision.providers.map(p => p.cpus), [2, 3, 1]);
  const fixed = await api.run("true", [], { cpus: 6, peers, policy: { placement: "residency", measure: false } });
  assert.equal(fixed.policy.placement, "residency");
  assert.deepEqual([fixed.primary, ...fixed.grants], [2, 3, 1]);
  await assert.rejects(api.run("true", [], { cpus: 6, peers: [narrow.url, { url: wide.url, cpus: 1 }] }), { status: 429 });
  await assert.rejects(api.run("true", [], { cpus: 6, peers: [{ url: wide.url, cpus: 2 }, { url: narrow.url, cpus: 2 }] }),
    { status: 422, name: "InsufficientCores" });
  await assert.rejects(api.run("true", [], { peers }), /explicit total cpus/);
  await assert.rejects(api.run("true", [], { cpus: 4, peers }), /at least one CPU left/);
  await assert.rejects(api.run("true", [], { cpus: 6, peers: [{ url: wide.url, cpus: 0 }] }), /positive integer/);
  const raw = [{ provider: wide.url, cpus: 3 }, { provider: narrow.url }];
  for (const options of [
    { hosts: 1, cpus: 6, peers: raw }, { cpus: 6, peers: raw }, { hosts: 3, peers: raw },
    { hosts: 3, cpus: 4, peers: raw }, { hosts: 3, cpus: 7, peers: raw },
    { hosts: 2, cpus: 3, peers: [{ provider: wide.url, cpus: 1.5 }] },
  ]) await assertError(await postRun(primary, options), 400, "BadRequest");
  for (const url of [primary, wide.url, narrow.url]) assert.equal((await advert(url)).active, 0);
});

test("a signed direct pair offers measured defaults within the admitted geometry", async t => {
  const ports = await Promise.all([portForProvider(), portForProvider()]);
  const origins = ports.map(p => "http://127.0.0.1:" + p);
  const link = address => ({ kind: "rdma", address, device: "verbs", port: 1, gidIndex: 0, prefix: 24, direct: true });
  const a = link("10.1.0.1"), b = link("10.1.0.2");
  const shape = { sectionBytes: 16 * 2**20, lowReservedBytes: 55 * 2**20, initrdReservedBytes: 8 * 2**20, secondaryCpuBytes: 2**20 };
  const image = { ...kernel, maxResidencyMembers: 2, memoryShape: shape };
  const host = { cores: 2, kernel: image, capabilities: { coherentPaging: { available: true }, lz4: { available: true } } };
  const leafImage = { ...image };
  const limits = { maxMemoryMiB: 8192 };
  const peer = await provider({ peerKey, limits, trustedPeers: origins, host: { ...host, kernel: leafImage, links: () => [b] },
    coordination: () => ({ host: "127.0.0.1", port: 7000 }) });
  t.after(peer.close);
  // A peer from before raw direct pages: the same lease without the newer field.
  const older = createHttpServer(async (incoming, outgoing) => {
    const body = await buffer(incoming);
    const reply = await fetch(peer.url + incoming.url, { method: incoming.method, headers: incoming.headers, ...(body.length && { body }) });
    const text = await reply.text();
    outgoing.writeHead(reply.status, { "content-type": "application/json" });
    if (!text) return outgoing.end();
    const legacy = JSON.parse(text);
    delete legacy.rawDirectDefaults;
    delete legacy.memory64Residency;
    outgoing.end(JSON.stringify(legacy));
  }).listen(0, "127.0.0.1");
  await once(older, "listening");
  t.after(() => older.close());
  const olderUrl = `http://127.0.0.1:${older.address().port}`;
  for (const [i, port] of ports.entries()) {
    const root = await provider({ port, peerKey, limits, learn: i === 1, trustedPeers: [peer.url, olderUrl], host: { ...host, links: () => [a] },
      startJob: job => ({ exitCode: 0, defaults: job.directRdmaDefaults ?? null, policy: job.policy }) });
    t.after(root.close);
  }
  async function request(root, overrides = {}, to = peer.url) {
    const response = await postRun(root, { hosts: 2, cpus: 2, peers: [{ provider: to, cpus: 1 }], poolDefaults: true, ...overrides });
    assert.equal(response.status, 200);
    return (await response.text()).trim().split("\n").map(line => JSON.parse(line)).find(e => e.type === "result").result;
  }
  assert.equal((await request(origins[0])).defaults, "residency-raw");
  assert.equal((await request(origins[0], {}, olderUrl)).defaults, "residency");
  const model = await request(origins[1]);
  assert.equal(model.defaults, "hold-raw");
  assert.equal(model.policy.ownership, "logistic");
  assert.equal(model.policy.compression, "lz4");
  assert.equal((await request(origins[0], { memoryMiB: 64 })).defaults, "hold-raw");
  // Above 4 GiB only a memory64 residency kernel has an owner table to steer by.
  assert.equal((await request(origins[0], { memoryMiB: 8192 })).defaults, "hold-raw");
  image.memory64Residency = true;
  assert.equal((await request(origins[0], { memoryMiB: 8192 })).defaults, "hold-raw");
  leafImage.memory64Residency = true;
  assert.equal((await request(origins[0], { memoryMiB: 8192 })).defaults, "residency-raw");
  assert.equal((await request(origins[0], { memoryMiB: 8192 }, olderUrl)).defaults, "hold");
  delete image.memory64Residency;
  for (const policy of [{}, { holdUs: 0 }, { compression: "off" }]) {
    assert.equal((await request(origins[0], { policy })).defaults, null);
  }
  delete image.memoryShape;
  assert.equal((await request(origins[0])).defaults, "hold-raw");
  image.memoryShape = shape;
  delete leafImage.maxResidencyMembers;
  assert.equal((await request(origins[0])).defaults, "hold-raw");
  leafImage.maxResidencyMembers = 2;
  delete image.maxResidencyMembers;
  assert.equal((await request(origins[0])).defaults, "hold-raw");
  b.direct = false;
  assert.equal((await request(origins[0])).defaults, null);
});

test("provider admission rejects an unsupported wake-up policy before executing", async t => {
  const root = await provider({ startJob: () => assert.fail("unsupported placement reached execution") });
  t.after(root.close);
  const peer = "http://peer.test";
  const request = { hosts: 2, cpus: 2, peers: [{ provider: peer }] };
  await assertError(await postRun(root.url, { ...request, policy: { placement: "missing" } }), 400, "BadRequest");
  await assertError(await postRun(root.url, { ...request, policy: { placement: "learned" } }), 503, "FabricUnavailableError");
  const unsupported = await postRun(root.url, { ...request, policy: { placement: "residency" } });
  assert.equal(unsupported.status, 503);
  assert.equal((await unsupported.json()).error.capability, "residencyPlacement");
  await assert.rejects(connect(root.url, { token }).run("true", [], {
    hosts: 2, cpus: 2, peers: [peer], policy: { placement: "learned" },
  }), { capability: "learnedPlacement" });
});

test("run returns wake-up counters, measured waits and pair calibration before stopping the guest", async () => {
  const fabric = { hosts: { primary: "a", secondary: "b" }, cpus: { primary: [0, 0], secondary: [1, 1] },
    policy: { placement: "learned" }, transport: { kind: "tls" }, stats: async () => ({}),
    placement: { stats: () => ({ members: ["a", "b"], waitUs: [23, 34] }), strata: () => [{ from: "b", to: "a" }] } };
  const { boot, calls } = fakeBoot({ fabric, exec: (_signal, cmd, args) => ({ exitCode: 0,
    stdout: cmd === "cat" && args[0] === "/proc/kwmove" ? "policy_decisions 7 policy_redirects 1\nmoved_to_0 1 moved_to_1 0\n" : "hello" }) });
  const result = await runCommand(boot, "a", "echo", ["hello"], { cpus: 2, fabric: {} });
  assert.equal(result.stdout, "hello");
  assert.deepEqual(result.fabric.placement, { members: ["a", "b"], waitUs: [23, 34], strata: [{ from: "b", to: "a" }],
    kwmove: { policy_decisions: 7, policy_redirects: 1, moved_to_0: 1, moved_to_1: 0 } });
  assert.deepEqual(calls.slice(-2), [["exec", "cat", "/proc/kwmove"], ["stop"]]);
});

test("fixed placement returns kernel wake-up counters without a calibration model", async () => {
  const fabric = { hosts: { primary: "a", secondary: "b" }, cpus: { primary: [0, 0], secondary: [1, 1] },
    policy: { placement: "residency" }, transport: { kind: "tls" }, stats: async () => ({}) };
  const { boot } = fakeBoot({ fabric, exec: (_signal, cmd, args) => ({ exitCode: 0,
    stdout: cmd === "cat" && args[0] === "/proc/kwmove" ? "residency_samples 12 residency_redirects 3" : "ok" }) });
  const result = await runCommand(boot, "a", "echo", [], { cpus: 2, fabric: {} });
  assert.deepEqual(result.fabric.placement, { kwmove: { residency_samples: 12, residency_redirects: 3 } });
});

test("shadow placement requires an explicit capability at both providers", async t => {
  const port = await portForProvider(), primary = `http://127.0.0.1:${port}`;
  const image = { ...kernel, learnedPlacement: true, shadowPlacement: true, maxPlacementMembers: 2 };
  const leaf = { ...image };
  const host = { cores: 2, kernel: image, capabilities: { coherentPaging: { available: true } } };
  const peer = await provider({ peerKey, trustedPeers: [primary], host: { ...host, kernel: leaf },
    coordination: () => ({ host: "127.0.0.1", port: 7000 }) });
  t.after(peer.close);
  let launches = 0;
  const root = await provider({ port, peerKey, host, trustedPeers: [peer.url], startJob: job => {
    launches++;
    return { exitCode: 0, placement: {}, mode: job.policy.placement };
  } });
  t.after(root.close);
  const api = connect(primary, { token }), options = { cpus: 2, peers: [peer.url], policy: { placement: "shadow" } };
  assert.equal((await api.run("true", [], options)).mode, "shadow");
  delete leaf.shadowPlacement;
  await assert.rejects(api.run("true", [], options), { capability: "shadowPlacement" });
  leaf.shadowPlacement = true;
  delete image.shadowPlacement;
  await assert.rejects(api.run("true", [], options), { capability: "shadowPlacement" });
  assert.equal(launches, 1);
  for (const url of [root.url, peer.url]) assert.equal((await advert(url)).active, 0);
});

test("a legacy kernel refuses nine-member placement before contacting peers", async t => {
  const peers = Array.from({ length: 8 }, (_, i) => ({ provider: "http://peer" + i + ".invalid" }));
  const host = { name: "legacy", cores: 2, kernel: { ...kernel, cpuLimit: 128, learnedPlacement: true },
    capabilities: { coherentPaging: { available: true } } };
  const root = await provider({ host, peerKey, trustedPeers: peers.map(p => p.provider), limits: { maxCpus: 128 },
    startJob: () => assert.fail("unsupported width reached execution") });
  t.after(root.close);
  const response = await postRun(root.url, { hosts: 9, cpus: 9, memoryMiB: 192, peers, policy: { placement: "learned" } });
  const failure = (await response.json()).error;
  assert.equal(response.status, 503);
  assert.equal(failure.capability, "learnedPlacement");
  assert.match(failure.reason, /supports 8 placement members/);
  assert.equal((await advert(root.url)).active, 0);
});

test("explicit CPU grants that exceed usable guest RAM fail before contacting the peer", async t => {
  const peer = "http://peer.invalid";
  const host = { name: "primary", cores: 4, kernel: { ...kernel, cpuLimit: 8, learnedPlacement: true,
    memoryShape: { sectionBytes: 16 * 2**20, lowReservedBytes: 69 * 2**20, initrdReservedBytes: 8 * 2**20, secondaryCpuBytes: 9 * 2**20 } },
    capabilities: { coherentPaging: { available: true } } };
  const root = await provider({ host, peerKey, trustedPeers: [peer], limits: { maxCpus: 8 },
    startJob: () => assert.fail("infeasible RAM grant reached execution") });
  t.after(root.close);
  const response = await postRun(root.url, { hosts: 2, cpus: 8, memoryMiB: 167, peers: [{ provider: peer, cpus: 4 }], policy: { placement: "learned" } });
  assert.equal(response.status, 503);
  const { error } = await response.json();
  assert.equal(error.capability, "learnedPlacement");
  assert.match(error.message, /at least 168 MiB/);
  assert.equal((await advert(root.url)).active, 0);
});

test("a run admits trusted late members only into its reserved slots", async t => {
  const port = await portForProvider(), primary = `http://127.0.0.1:${port}`;
  const hotKernel = { ...kernel, cpuHotplug: true };
  const host = { name: "managed", cores: 4, kernel: hotKernel, capabilities: { coherentPaging: { available: true } } };
  const opts = { peerKey, trustedPeers: [primary], host, coordination: () => ({ host: "127.0.0.1", port: 7000 }) };
  const a = await provider(opts), b = await provider(opts);
  const mismatch = await provider({ ...opts, host: { ...host, kernel: { ...hotKernel, digest: "other" } } });
  for (const peer of [a, b, mismatch]) t.after(peer.close);
  const booted = Promise.withResolvers(), finish = Promise.withResolvers(), started = Promise.withResolvers(), activate = Promise.withResolvers();
  const calls = [];
  const leader = await provider({ port, peerKey, trustedPeers: [a.url, b.url, mismatch.url], host, limits: { maxCpus: 6 },
    async startJob(job, { registerMembership, onEvent }) {
      assert.equal(job.primaryCpus, 2);
      assert.equal(job.cpus, 4);
      assert.deepEqual(job.reserve, [{ slot: "west", cpus: 1 }]);
      registerMembership(async (slot, peer) => {
        calls.push(peer?.lease);
        assert.equal(slot, "west");
        if (calls.length === 1) throw new Error("failed before first CPU start");
        if (calls.length === 2) {
          assert.equal(peer.provider, b.url);
          started.resolve();
          await activate.promise;
          throw Object.assign(new Error("Linux online check timed out"), { memberActive: true, member: { identity: "late" } });
        }
        assert.equal(peer, undefined);
        return { identity: "late", cpus: [3, 3], online: "0-3" };
      });
      onEvent({ type: "booted" });
      await finish.promise;
      registerMembership(undefined);
      return { exitCode: 0, placement: {} };
    } });
  t.after(leader.close);
  const api = connect(primary, { token });
  let id;
  const run = api.run("wait", [], { cpus: 4, peers: [{ url: a.url, cpus: 1 }], reserve: [{ slot: "west", cpus: 1 }],
    onEvent(e) {
      if (e.type === "accepted") id = e.id;
      if (e.type === "booted") booted.resolve();
    } });
  try {
    await Promise.race([booted.promise, run.then(() => assert.fail("guest exited before boot"))]);
    const add = (provider, slot = "west") => api.addMember(id, { slot, provider });
    await assert.rejects(connect(primary, { token: "other" }).addMember(id, { slot: "west", provider: b.url }), { status: 401 });
    await assert.rejects(add("http://unknown.test"), { status: 403 });
    await assert.rejects(add(b.url, "north"), { status: 400 });
    await assert.rejects(add(a.url), { status: 409 });
    await assert.rejects(add(mismatch.url), { status: 412 });
    await assert.rejects(add(b.url), /before first CPU start/);
    assert.equal((await advert(b.url)).active, 0);
    const joining = add(b.url);
    await started.promise;
    await assert.rejects(add(b.url), { status: 409 });
    activate.resolve();
    await assert.rejects(joining, { memberActive: true, status: 409 });
    assert.equal((await advert(b.url)).active, 1);
    assert.deepEqual(await add(b.url), { identity: "late", cpus: [3, 3], online: "0-3" });
    await assert.rejects(add(b.url), { status: 409 });
    assert.equal(calls.length, 3);
    assert.notEqual(calls[0], calls[1]);
  } finally {
    activate.resolve(); finish.resolve();
    const result = await run;
    assert.equal(result.placement.decision.hosts, 3);
    assert.equal(result.placement.decision.providers.at(-1).host, "late");
  }
  assert.equal((await advert(b.url)).active, 0);
  await assert.rejects(api.addMember(id, { slot: "west", provider: b.url }), { status: 404 });
});

test("a reserved run takes its last CPU count and members from the live guest", async () => {
  let online = 2, execs = 0;
  const vm = { memoryMiB: 256, fabric: { hosts: { primary: "one" }, cpus: { primary: [0, 0] },
    members: [{ host: "two", first: 1, count: 1 }], transport: {}, stats: async () => ({}) },
    stop: async () => {}, async exec(command) {
      if (command === "wait") {
        vm.fabric.members.push({ host: "three", first: 2, count: 1 });
        online++; execs++;
      }
      return { stdout: `0-${online - 1}\nMemTotal: 160000 kB\n`, exitCode: 0 };
    } };
  let ready;
  const run = await runCommand(async () => vm, "one", "wait", [], { cpus: 3, fabric: { reserve: [{ slot: "west", cpus: 1 }] },
    onVm(value) { ready = value; } });
  assert.equal(ready, vm);
  assert.equal(execs, 1);
  assert.equal(run.placement.guest.onlineCpus, 3);
  assert.deepEqual(run.placement.hosts.map(h => h.name), ["one", "two", "three"]);
});

test("managed reservations require stable sizes, room on the primary and a hotplug kernel", async t => {
  const peers = [{ provider: "https://peer.test", cpus: 1 }];
  const reserve = [{ slot: "spare", cpus: 1 }];
  const shape = { command: "true", hosts: 2, cpus: 3, peers, reserve };
  const limits = { maxCpus: 6, maxMemoryMiB: 256 };
  assert.deepEqual(validateJob(shape, limits).reserve, reserve);
  for (const change of [{ reserve: [...reserve, ...reserve] }, { reserve: [{ slot: "s", cpus: -1 }] },
    { reserve: [{ slot: "", cpus: 1 }] }, { cpus: 2 }, { peers: [{ provider: "https://peer.test" }] },
    { cpus: undefined }, { hosts: 1, peers: [] }]) {
    assert.throws(() => validateJob({ ...shape, ...change }, limits), /reserve|grant|Reservation/i);
  }
  const root = await provider({ startJob: () => assert.fail("missing hotplug feature reached boot") });
  t.after(root.close);
  await assertError(await postRun(root.url, shape), 503, "FabricUnavailableError");
});

test("40 CPU providers verify memory64 residency on both ends of a 16 GiB lease", async t => {
  const port = await portForProvider(), primary = "http://127.0.0.1:" + port;
  const image = { ...kernel, cpuLimit: 40, maxResidencyMembers: 2, memory64Residency: true };
  const limits = { maxCpus: 40, oneHostCpus: 20, maxMemoryMiB: 16384, hosts: 2 };
  const host = { kernel: image, cores: 20, capabilities: { coherentPaging: { available: true } } };
  const leaf = { ...image };
  const peer = await provider({ peerKey, limits, host: { ...host, kernel: leaf }, trustedPeers: [primary],
    coordination: () => ({ host: "127.0.0.1", port: 7000 }) });
  t.after(peer.close);
  const root = await provider({ port, peerKey, limits, host, trustedPeers: [peer.url], startJob(job, { peers }) {
    return { exitCode: 0, placement: {}, primary: job.primaryCpus, secondary: peers[0].grant.cpus, policy: job.policy.placement };
  } });
  t.after(root.close);
  const api = connect(primary, { token });
  const options = { hosts: 2, cpus: 40, memoryMiB: 16384, peers: [{ url: peer.url, cpus: 20 }], policy: { placement: "residency" } };
  const result = await api.run("test", [], options);
  assert.deepEqual([result.primary, result.secondary, result.policy], [20, 20, "residency"]);
  delete leaf.memory64Residency;
  await assert.rejects(api.run("test", [], options), { capability: "residencyPlacement" });
  assert.equal((await advert(peer.url)).active, 0);
  delete image.memory64Residency;
  await assert.rejects(api.run("test", [], options), { capability: "residencyPlacement" });
});
