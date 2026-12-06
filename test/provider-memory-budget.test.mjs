import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { pinnedRequest, readMembershipBody } from "@fabric/contract/membership-tls";
import { connect } from "@fabric/client/connect";
import { selectProviders } from "@fabric/client/select-providers";
import { isAdvert, isCapabilities } from "@fabric/client/wire";
import { providerMemoryLimits } from "@fabric/provider/memory-budget";
import { createComputeServer } from "@fabric/provider/provider-http";
import { providerIdentity } from "@fabric/provider/provider-identity";
import { createWorkspaceServer } from "@fabric/provider/workspace-provider";

const token = "provider-memory-budget-token";
const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };

async function listen(t, server, cleanup = () => {}) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    try { await cleanup(); }
    finally {
      server.cancelJobs();
      server.closeAllConnections();
      await server[Symbol.asyncDispose]();
    }
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function provider(t, { cleanup, ...options } = {}) {
  const server = createComputeServer({ token, capabilities: () => ({}), startJob: () => ({ exitCode: 0 }), ...options,
    limits: { maxCpus: 8, maxMemoryMiB: 1024, concurrency: 8, memoryBudgetMiB: 768, ...options.limits } });
  return { server, url: await listen(t, server, cleanup) };
}

const post = (url, body = {}, signal) => fetch(`${url}/v1/runs`, {
  method: "POST", headers, signal, body: JSON.stringify({ command: "work", cpus: 1, memoryMiB: 512, ...body }),
});

async function capacity(url, path = "advert") {
  const response = await fetch(`${url}/v1/${path}`, { headers });
  assert.equal(response.status, 200);
  return response.json();
}

async function released(url, expected = 768) {
  for (let i = 0; i < 200; i++) {
    const advert = await capacity(url);
    if (advert.freeMemoryMiB === expected) return advert;
    await delay(5);
  }
  assert.fail(`The provider did not release its memory reservation to ${expected} MiB`);
}

test("startup guest memory budgets honor the effective ceiling, headroom and engine limit", () => {
  assert.deepEqual(providerMemoryLimits({}, { memoryLimitMiB: 1024 }), {
    memoryLimitMiB: 1024, memoryBudgetMiB: 896, memoryHeadroomMiB: 128, maxMemoryMiB: 896,
  });
  assert.deepEqual(providerMemoryLimits({}, { memoryLimitMiB: 8192 }), {
    memoryLimitMiB: 8192, memoryBudgetMiB: 7372, memoryHeadroomMiB: 820, maxMemoryMiB: 2048,
  });
  assert.deepEqual(providerMemoryLimits({ memoryBudgetMiB: 512, maxMemoryMiB: 1024 }, { memoryLimitMiB: 1024 }), {
    memoryLimitMiB: 1024, memoryBudgetMiB: 512, memoryHeadroomMiB: 512, maxMemoryMiB: 512,
  });
  assert.equal(providerMemoryLimits({ maxMemoryMiB: 4096 }, { memoryLimitMiB: 8192, engineMemoryLimitMiB: 2048 }).maxMemoryMiB, 2048);
  for (const value of [NaN, Infinity, 0, -1, 63, 128.5]) {
    assert.throws(() => providerMemoryLimits({ memoryBudgetMiB: value }, { memoryLimitMiB: 1024 }), /memoryBudgetMiB/);
  }
  assert.throws(() => providerMemoryLimits({ memoryBudgetMiB: 1025 }, { memoryLimitMiB: 1024 }), /effective memory limit/);
  assert.throws(() => providerMemoryLimits({}, { memoryLimitMiB: 128 }), /headroom/);
});

test("embedded providers keep a finite compatibility budget and an attainable default guest size", async t => {
  const legacy = await provider(t, { limits: { maxMemoryMiB: 512, concurrency: 3, memoryBudgetMiB: undefined } });
  assert.equal((await capacity(legacy.url)).memoryBudgetMiB, 1536);
  let received;
  const limited = await provider(t, { limits: { maxMemoryMiB: 1024, memoryBudgetMiB: 512 },
    startJob: job => { received = job.memoryMiB; return { exitCode: 0 }; } });
  assert.equal((await capacity(limited.url)).maxGuestMemoryMiB, 512);
  assert.equal((await capacity(limited.url, "capabilities")).limits.maxMemoryMiB, 512);
  const defaultJob = await post(limited.url, { memoryMiB: undefined });
  assert.equal(defaultJob.status, 200);
  await defaultJob.text();
  assert.equal(received, 512);
  const oversized = await post(limited.url, { memoryMiB: 513 });
  assert.equal(oversized.status, 400);
  assert.equal((await oversized.json()).error.name, "BadRequest");
});

test("concurrent CPU-light guest jobs reserve aggregate RAM before acceptance", { timeout: 10000 }, async t => {
  const gates = new Map();
  const { url } = await provider(t, {
    cleanup: () => { for (const gate of gates.values()) gate.resolve(); },
    startJob: async ({ command }) => {
      const gate = Promise.withResolvers();
      gates.set(command, gate);
      await gate.promise;
      return { exitCode: 0 };
    },
  });
  const responses = await Promise.all(["first", "second"].map(command => post(url, { command })));
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 429]);
  const refusal = await responses.find(response => response.status === 429).json();
  assert.equal(refusal.error.name, "Busy");
  assert.match(refusal.error.message, /256 MiB.*768 MiB.*512 MiB/);
  assert.equal(gates.size, 1);
  const firstDone = responses.find(response => response.status === 200).text();
  const advert = await capacity(url);
  assert.equal(advert.active, 1);
  assert.equal(advert.freeCores, 7);
  assert.equal(advert.memoryBudgetMiB, 768);
  assert.equal(advert.reservedMemoryMiB, 512);
  assert.equal(advert.freeMemoryMiB, 256);
  assert.equal((await capacity(url, "capabilities")).reservedMemoryMiB, 512);
  const smaller = await post(url, { command: "smaller", memoryMiB: 256 });
  assert.equal(smaller.status, 200);
  const smallerDone = smaller.text();
  assert.equal((await capacity(url)).freeMemoryMiB, 0);
  [...gates].find(([name]) => name !== "smaller")[1].resolve();
  await firstDone;
  assert.equal((await capacity(url)).freeMemoryMiB, 512);
  gates.get("smaller").resolve();
  await smallerDone;
  assert.equal((await released(url)).reservedMemoryMiB, 0);
});

test("cancellation retains guest RAM until the worker actually finishes", { timeout: 10000 }, async t => {
  const cancelled = Promise.withResolvers(), stopped = Promise.withResolvers();
  const { url } = await provider(t, {
    cleanup: () => stopped.resolve(),
    startJob: async (_job, { signal }) => {
      await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      cancelled.resolve();
      await stopped.promise;
      throw signal.reason;
    },
  });
  const controller = new AbortController();
  const response = await post(url, {}, controller.signal);
  assert.equal(response.status, 200);
  const ended = response.text().catch(error => error);
  controller.abort();
  await cancelled.promise;
  assert.equal((await capacity(url)).freeMemoryMiB, 256);
  const refused = await post(url);
  assert.equal(refused.status, 429);
  await refused.json();
  stopped.resolve();
  await ended;
  assert.equal((await released(url)).reservedMemoryMiB, 0);
});

test("worker failures and deadline cleanup release guest memory", { timeout: 10000 }, async t => {
  const { url } = await provider(t, { limits: { maxSeconds: 0.05 }, startJob: async (job, { signal }) => {
    if (job.command === "failure") throw new Error("worker failed");
    await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    throw signal.reason;
  } });
  for (const command of ["failure", "deadline"]) {
    const response = await post(url, { command });
    assert.equal(response.status, 200);
    const events = (await response.text()).trim().split("\n").map(JSON.parse);
    assert.equal(events.at(-1).type, "error");
    assert.equal((await capacity(url)).reservedMemoryMiB, 0);
  }
});

test("legacy capacity parsers and placement accept old replies but filter actual available guest RAM", () => {
  const offer = (name, freeMemoryMiB, maxGuestMemoryMiB = 2048) => ({ name, origin: `https://${name}.test`, advert: {
    api: 1, freeCores: 4, maxGuestCpus: 8, maxGuestMemoryMiB, ...(freeMemoryMiB !== undefined && { freeMemoryMiB }),
  } });
  const small = offer("a", 512), roomy = offer("b", 2048), legacy = offer("legacy");
  assert.equal(selectProviders([small, roomy], { cpus: 1 }).name, "b");
  assert.equal(selectProviders([small, roomy], { cpus: 1, memoryMiB: 512 }).name, "a");
  assert.equal(selectProviders([legacy], { cpus: 1 }).name, "legacy");
  const caps = { active: 0, limits: { maxMemoryMiB: 2048, concurrency: 2 } };
  assert.equal(isCapabilities(caps), true);
  assert.equal(isAdvert(legacy.advert), true);
  for (const free of [null, "2048", NaN, Infinity, -1, 2048.5]) {
    assert.equal(isCapabilities({ ...caps, freeMemoryMiB: free }), false);
    assert.equal(isAdvert({ ...legacy.advert, freeMemoryMiB: free }), false);
    assert.throws(() => selectProviders([offer("bad", free)], { memoryMiB: 64 }), { capability: "placement" });
  }
  assert.throws(() => selectProviders([offer("full", 0)], { memoryMiB: 64 }), { capability: "placement" });
  assert.equal(selectProviders([offer("small-default", 128, 128)]).name, "small-default");
});

test("legacy workspace processes do not consume or advertise guest RAM reservations", { skip: process.platform === "win32", timeout: 10000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "fabric-process-budget-"));
  const finish = join(directory, "finish");
  const server = await createWorkspaceServer({ token, workspaces: { project: directory }, cpus: 4, concurrency: 2,
    maxMemoryMiB: 512, memoryBudgetMiB: 64 });
  const url = await listen(t, server, () => writeFile(finish, "done"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const advertised = await capacity(url, "capabilities");
  assert.equal(advertised.backend, "workspace");
  assert.equal(advertised.limits.maxMemoryMiB, 512);
  assert.equal(advertised.freeMemoryMiB, undefined);
  assert.equal((await capacity(url)).freeMemoryMiB, undefined);
  const client = connect(url, { token });
  const ready = [Promise.withResolvers(), Promise.withResolvers()];
  const jobs = ready.map(started => client.run(process.execPath, ["-e", `
    console.log('ready');
    const timer = setInterval(() => {
      if (require('node:fs').existsSync('finish')) { clearInterval(timer); }
    }, 10);
  `], { cpus: 1, memoryMiB: 512, cwd: "/workspace/project", onEvent(event) {
    if (event.type === "output") started.resolve();
  } }));
  await Promise.all(ready.map(started => started.promise));
  assert.equal(server.active.size, 2);
  assert.equal(server.reservedMemoryMiB(), 0);
  assert.equal(server.freeMemoryMiB(), 64);
  await writeFile(finish, "done");
  assert.ok((await Promise.all(jobs)).every(result => result.exitCode === 0));
});

test("a workspace server with a guest adapter accounts for its legacy guest runs", { skip: process.platform === "win32", timeout: 10000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "fabric-adapter-budget-"));
  const stopped = Promise.withResolvers();
  const server = await createWorkspaceServer({ token, workspaces: { project: directory }, cpus: 4, concurrency: 2,
    maxMemoryMiB: 1024, memoryBudgetMiB: 512,
    startGuest: async () => { await stopped.promise; return { exitCode: 0 }; } });
  const url = await listen(t, server, () => stopped.resolve());
  t.after(() => rm(directory, { recursive: true, force: true }));
  const reply = await post(url, { memoryMiB: undefined });
  assert.equal(reply.status, 200);
  const done = reply.text();
  assert.equal(server.reservedMemoryMiB(), 512);
  const advertised = await capacity(url, "capabilities");
  assert.equal(advertised.limits.maxMemoryMiB, 512);
  assert.equal(advertised.freeMemoryMiB, 0);
  const refused = await post(url);
  assert.equal(refused.status, 429);
  await refused.json();
  stopped.resolve();
  await done;
  assert.equal(server.reservedMemoryMiB(), 0);
});

test("native and Wasm guest jobs share one budget while workspace process jobs remain independent", { skip: process.platform === "win32", timeout: 10000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "fabric-typed-memory-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const identity = await providerIdentity(directory);
  const gates = new Map(), received = [];
  const backends = [{ kind: "wasm", cost: "emulated", wasmKernel: "a".repeat(64), jit: false },
    { kind: "native-vm", cost: "native", hypervisor: "kvm", nativeLinuxImage: "b".repeat(64) }];
  let url;
  const server = await createWorkspaceServer({
    membership: { origin: () => url, route: async () => false, authorize: () => identity.id },
    providerId: identity.id, workspaces: { project: directory }, cpus: 4, concurrency: 4,
    maxMemoryMiB: 1024, memoryBudgetMiB: 512, guestBackends: backends,
    tls: { key: identity.key, cert: identity.cert },
    startGuest: async job => {
      received.push(job.backend);
      const gate = Promise.withResolvers();
      gates.set(job.command, gate);
      await gate.promise;
      return { exitCode: 0, stdout: "ok", stderr: "", backend: backends.find(backend => backend.kind === job.backend),
        placement: { mode: "local", guest: { onlineCpus: 1, online: "0", linuxMemTotalMiB: 512 } },
        timing: { bootMs: 0, execMs: 1, stopMs: 0 } };
    },
  });
  url = (await listen(t, server, () => { for (const gate of gates.values()) gate.resolve(); })).replace("http:", "https:");
  const address = { id: identity.id, url };
  const submit = (kind, body) => pinnedRequest(address, `/v1/${kind}/${identity.id}/${randomUUID()}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const guest = backend => ({ isolation: "guest", where: { kind: "any" }, command: backend, backend, cpus: 1, memoryMiB: 512 });
  const native = await submit("guest-jobs", guest("native-vm"));
  assert.equal(native.statusCode, 200);
  const nativeDone = readMembershipBody(native, 65536);
  assert.equal(server.reservedMemoryMiB(), 512);
  const refused = await submit("guest-jobs", guest("wasm"));
  assert.equal(refused.statusCode, 429);
  assert.equal(JSON.parse((await readMembershipBody(refused)).toString()).status, "refused");
  assert.deepEqual(received, ["native-vm"]);
  const processResponse = await submit("jobs", { isolation: "process", where: { kind: "workspace", cwd: "/workspace/project" },
    command: "/bin/sh", args: ["-c", "printf process"], cpus: 1 });
  assert.equal(processResponse.statusCode, 200);
  const outcome = (await readMembershipBody(processResponse)).toString().trim().split("\n").map(JSON.parse).at(-1);
  assert.equal(outcome.status, "done");
  assert.equal(outcome.receipt.kind, "process");
  assert.equal(server.freeMemoryMiB(), 0);
  gates.get("native-vm").resolve();
  await nativeDone;
  assert.equal(server.freeMemoryMiB(), 512);
  const wasm = await submit("guest-jobs", guest("wasm"));
  assert.equal(wasm.statusCode, 200);
  const wasmDone = readMembershipBody(wasm);
  assert.equal(server.reservedMemoryMiB(), 512);
  gates.get("wasm").resolve();
  await wasmDone;
  assert.deepEqual(received, ["native-vm", "wasm"]);
  assert.equal(server.reservedMemoryMiB(), 0);
});
