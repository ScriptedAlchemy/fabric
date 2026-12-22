import "./private-home.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os, { tmpdir } from "node:os";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { parseOffer } from "@fabric/contract";
import { hostMemoryHeader, wasmCpuStateLimit, wasmCpuStateRefusal } from "@fabric/contract/membership";
import { evaluateGuest, placeFleetJob } from "@fabric/client/provider-pool";
import { providerMemoryBudget } from "@fabric/provider/memory-budget";
import { defaultMemoryFloorMiB } from "@fabric/provider/host-memory";
import { providerFixture, events, wasmBackend } from "./provider-fixture.mjs";

async function released(server, expected = 768) {
  for (let i = 0; i < 200; i++) {
    if (server.freeMemoryMiB() === expected) return;
    await delay(5);
  }
  assert.fail(`The provider did not release its memory reservation to ${expected} MiB`);
}

test("the startup guest memory budget honors the effective ceiling and host headroom", () => {
  assert.equal(providerMemoryBudget(undefined, 1024), 896);
  assert.equal(providerMemoryBudget(undefined, 8192), 7372);
  assert.equal(providerMemoryBudget(512, 1024), 512);
  for (const value of [NaN, Infinity, 0, -1, 63, 128.5]) {
    assert.throws(() => providerMemoryBudget(value, 1024), /memoryBudgetMiB/);
  }
  assert.throws(() => providerMemoryBudget(1025, 1024), /effective memory limit/);
  assert.throws(() => providerMemoryBudget(undefined, 128), /headroom/);
});

test("embedded providers use a finite budget and an attainable default guest size", async t => {
  const embedded = await providerFixture(t, { limits: { maxMemoryMiB: 512, concurrency: 3, memoryBudgetMiB: undefined } });
  assert.equal((await embedded.view()).offer.freeMemoryMiB, 1536);
  let received;
  const limited = await providerFixture(t, { limits: { maxMemoryMiB: 1024, memoryBudgetMiB: 512 },
    startGuest: job => { received = job.memoryMiB; return {}; } });
  assert.equal((await limited.view()).capabilities.limits.maxGuestMemoryMiB, 512);
  const response = await limited.submit({ memoryMiB: undefined });
  assert.equal(response.status, 200);
  assert.equal((await events(response)).at(-1).status, "done");
  assert.equal(received, 512);
  const oversized = await limited.submit({ memoryMiB: 513 });
  assert.equal(oversized.status, 400);
  assert.ok(oversized.refusal);
});

test("concurrent CPU-light guest jobs reserve aggregate RAM before acceptance", { timeout: 10000 }, async t => {
  const gates = new Map();
  const provider = await providerFixture(t, {
    cleanup: () => { for (const gate of gates.values()) gate.resolve(); },
    startGuest: async ({ command }) => {
      const gate = Promise.withResolvers();
      gates.set(command, gate);
      await gate.promise;
      return {};
    },
  });
  const responses = await Promise.all(["first", "second"].map(command => provider.submit({ command })));
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 429]);
  const { refusal } = responses.find(response => response.status === 429);
  assert.equal(refusal.name, "Busy");
  assert.match(refusal.message, /256 MiB.*768 MiB.*512 MiB/);
  assert.equal(gates.size, 1);
  const firstDone = events(responses.find(response => response.status === 200));
  const { offer } = await provider.view();
  assert.equal(provider.server.active.size, 1);
  assert.equal(offer.freeCores, 7);
  assert.equal(provider.server.reservedMemoryMiB(), 512);
  assert.equal(offer.freeMemoryMiB, 256);
  const smaller = await provider.submit({ command: "smaller", memoryMiB: 256 });
  assert.equal(smaller.status, 200);
  const smallerDone = events(smaller);
  assert.equal((await provider.view()).offer.freeMemoryMiB, 0);
  [...gates].find(([name]) => name !== "smaller")[1].resolve();
  assert.equal((await firstDone).at(-1).status, "done");
  assert.equal((await provider.view()).offer.freeMemoryMiB, 512);
  gates.get("smaller").resolve();
  assert.equal((await smallerDone).at(-1).status, "done");
  await released(provider.server);
  assert.equal(provider.server.reservedMemoryMiB(), 0);
});

test("live headroom reserves full declarations and refreshes before the next admission", { timeout: 10_000 }, async t => {
  const allDone = Promise.withResolvers();
  const floor = 1024;
  let available = floor + 256 + 64;
  const ran = [];
  const provider = await providerFixture(t, {
    limits: { memoryFloorMiB: floor, maxMemoryMiB: 2048, memoryBudgetMiB: 8192 },
    readAvailableMemoryMiB: () => available,
    cleanup: () => allDone.resolve(),
    startGuest: async ({ command }) => { ran.push(command); await allDone.promise; return {}; },
  });
  assert.equal((await provider.view()).offer.freeMemoryMiB, 320);
  assert.equal((await provider.submit({ command: "too-big", memoryMiB: 1990 })).status, 429);
  const first = await provider.submit({ command: "big", memoryMiB: 256 });
  assert.equal(first.status, 200);
  const small = await provider.submit({ command: "small", memoryMiB: 64 });
  assert.equal(small.status, 200);
  const refused = await provider.submit({ command: "refused", memoryMiB: 64 });
  assert.equal(refused.status, 429);
  assert.match(refused.refusal.message, /1344 MiB available.*1024 MiB floor.*64 MiB/);
  assert.equal((await provider.view()).offer.freeMemoryMiB, 0);
  assert.deepEqual(ran, ["big", "small"]);
  allDone.resolve();
  await Promise.all([events(first), events(small)]);
  available = floor - 1;
  await released(provider.server, 0);
  const pressured = await provider.submit({ memoryMiB: 64 });
  assert.equal(pressured.status, 429);
  assert.match(pressured.refusal.message, /1023 MiB available.*1024 MiB floor/);
});

test("a per-guest CPU limit leaves the rest of the provider's cores available to other guests", { timeout: 10000 }, async t => {
  const allStarted = Promise.withResolvers(), stop = Promise.withResolvers();
  let started = 0;
  const provider = await providerFixture(t, {
    limits: { maxCpus: 1, cpuBudget: 4, concurrency: 4, memoryBudgetMiB: 512 },
    cleanup: () => stop.resolve(),
    startGuest: async () => {
      if (++started === 4) allStarted.resolve();
      await stop.promise;
      return {};
    },
  });
  const tooWide = await provider.submit({ cpus: 2, memoryMiB: 64 });
  assert.equal(tooWide.status, 400);
  const guests = await Promise.all(Array.from({ length: 4 }, () => provider.submit({ memoryMiB: 64 })));
  const streams = guests.map(events);
  assert.deepEqual(guests.map(response => response.status), [200, 200, 200, 200]);
  await allStarted.promise;
  const { offer } = await provider.view();
  assert.deepEqual([offer.freeCores, offer.freeSlots, offer.freeMemoryMiB], [0, 0, 256]);
  stop.resolve();
  for (const stream of await Promise.all(streams)) {
    assert.deepEqual(stream.slice(0, -1).map(event => event.type), ["accepted", "stopped"]);
    assert.equal(stream.at(-1).receipt.placement.onlineCpus, 1);
  }
  assert.equal((await provider.view()).offer.freeCores, 4);
});

test("measured idle cores admit guests past the reservations, up to twice the cores and never past the memory", { timeout: 10000 }, async t => {
  const gates = [], streams = [];
  // Whole milliseconds, so adding 15,000 never rounds to just under 15 seconds.
  let idle = 0, clock = Math.ceil(performance.now());
  t.mock.method(performance, "now", () => clock);
  const provider = await providerFixture(t, {
    limits: { maxCpus: 4, cpuBudget: 4, concurrency: 8, memoryBudgetMiB: 1024 }, idleCores: () => idle,
    cleanup: () => { for (const gate of gates) gate.resolve(); },
    startGuest: async () => { const gate = Promise.withResolvers(); gates.push(gate); await gate.promise; return {}; },
  });
  const free = () => provider.server.freeCores();
  const start = async (command, cpus, memoryMiB = 256) => {
    const response = await provider.submit({ command, cpus, memoryMiB });
    if (response.status === 200) streams.push(events(response));
    return response;
  };
  assert.equal(free(), 4);
  assert.equal((await start("reserves", 4)).status, 200);
  assert.equal(free(), 0);
  // The new guest's load is not in the reading yet, so its cores do not count as idle.
  idle = 3;
  assert.equal(free(), 0);
  clock += 15_000;
  assert.equal(free(), 3);
  assert.equal((await start("shares", 2)).status, 200);
  assert.equal(free(), 1);
  assert.match((await start("too wide", 2)).refusal.message, /1 free cores/);
  clock += 15_000;
  idle = 4;
  assert.equal(free(), 2);
  assert.match((await start("too large", 1, 600)).refusal.message, /unreserved guest memory/);
  assert.equal((await start("fills", 2)).status, 200);
  clock += 15_000;
  assert.equal(free(), 0, "reservations stop at twice the cores");
  idle = 0;
  gates[0].resolve();
  while (provider.server.active.size > 2) await new Promise(resolve => setImmediate(resolve));
  assert.equal(free(), 0, "a busy host offers only unreserved cores");
  for (const gate of gates) gate.resolve();
  for (const stream of await Promise.all(streams)) assert.equal(stream.at(-1).status, "done");
});

test("a Span member may use every core left up to twice the cores, whatever is idle", { timeout: 10000 }, async t => {
  const stop = Promise.withResolvers(), jobs = [];
  const provider = await providerFixture(t, {
    limits: { maxCpus: 4, cpuBudget: 4, concurrency: 8, memoryBudgetMiB: 1024 }, idleCores: () => 0,
    connectSpanPeer: async () => assert.fail("one member needs no peer"),
    cleanup: () => stop.resolve(),
    startGuest: async () => { await stop.promise; return {}; },
  });
  const client = provider.client();
  const member = cpus => {
    const id = randomUUID(), admitted = Promise.withResolvers();
    const ended = client.submit(provider.address, { kind: "guest", id, grant: provider.token, mountGrants: [], stdin: true,
      job: { isolation: "guest", where: { kind: "any" }, command: "agent", cpus, memoryMiB: 128 },
      span: { jobs: [{ provider: provider.key.id, job: id }], agentBytes: 1 },
    }, { signal: t.signal, settle: true, onEvent() {}, onAdmitted: () => admitted.resolve("admitted") });
    jobs.push(ended);
    return Promise.race([admitted.promise, ended.then(result => result.refused.message)]);
  };
  assert.equal(await member(3), "admitted");
  assert.equal(await member(4), "admitted", "its replacement fits beside it");
  assert.equal(provider.server.freeCores(), 0);
  assert.match((await provider.submit({ cpus: 1, memoryMiB: 128 })).refusal.message, /0 free cores/, "other guests still need idle cores");
  assert.match(await member(2), /1 free cores/);
  assert.equal(await member(1), "admitted");
  stop.resolve();
  await Promise.all(jobs);
  assert.equal(provider.server.freeCores(), 4);
});

test("live headroom allows 24 lightweight guests to fill all 24 cores", { timeout: 10_000 }, async t => {
  const stop = Promise.withResolvers();
  const provider = await providerFixture(t, {
    limits: { maxCpus: 1, cpuBudget: 24, concurrency: 24, maxMemoryMiB: 2048, memoryBudgetMiB: 49_152, memoryFloorMiB: 1024 },
    readAvailableMemoryMiB: () => 7168,
    cleanup: () => stop.resolve(),
    startGuest: async () => { await stop.promise; return {}; },
  });
  const jobs = await Promise.all(Array.from({ length: 24 }, () => provider.submit({ memoryMiB: 256 })));
  assert.ok(jobs.every(job => job.status === 200));
  assert.equal(provider.server.reservedMemoryMiB(), 6144);
  const { offer } = await provider.view();
  assert.deepEqual([offer.freeCores, offer.freeSlots, offer.freeMemoryMiB], [0, 0, 0]);
  assert.ok(parseOffer(offer).ok, "the body keeps the shape that older readers accept");
  assert.equal((await provider.request("/v1/membership/view")).headers.get(hostMemoryHeader), "7168");
  stop.resolve();
  const receipts = await Promise.all(jobs.map(events));
  assert.ok(receipts.every(stream => stream.at(-1).status === "done"));
});

test("disconnect cancellation retains guest RAM until the worker actually finishes", { timeout: 10000 }, async t => {
  const cancelled = Promise.withResolvers(), stopped = Promise.withResolvers();
  const provider = await providerFixture(t, {
    cleanup: () => stopped.resolve(),
    startGuest: async (_job, { signal }) => {
      await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      cancelled.resolve();
      await stopped.promise;
      throw signal.reason;
    },
  });
  const client = provider.client();
  const response = await provider.submit({}, { client });
  assert.equal(response.status, 200);
  const ended = events(response);
  client.close();
  await cancelled.promise;
  assert.equal((await provider.view()).offer.freeMemoryMiB, 256);
  const refused = await provider.submit();
  assert.equal(refused.status, 429);
  stopped.resolve();
  await ended;
  await released(provider.server);
  assert.equal(provider.server.reservedMemoryMiB(), 0);
});

test("worker failures and deadline cleanup release guest memory", { timeout: 10000 }, async t => {
  const provider = await providerFixture(t, { limits: { maxSeconds: 0.05 }, startGuest: async (job, { signal }) => {
    if (job.command === "failure") throw new Error("worker failed");
    await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    throw signal.reason;
  } });
  for (const command of ["failure", "deadline"]) {
    const response = await provider.submit({ command });
    assert.equal(response.status, 200);
    assert.equal((await events(response)).at(-1).status, "lost");
    assert.equal(provider.server.reservedMemoryMiB(), 0);
  }
});

test("typed membership offers carry finite guest RAM and fleet placement honors reservations", async t => {
  const provider = await providerFixture(t, { limits: { maxMemoryMiB: 2048, memoryBudgetMiB: 4096 } });
  const { capabilities, offer } = await provider.view();
  assert.equal(parseOffer(offer).ok, true);
  assert.equal(offer.freeGuestBudgetMiB, 4096);
  const ready = { state: "ready", capabilities, offer: { ...offer, freeMemoryMiB: 1024, freeGuestBudgetMiB: 4096 } };
  const job = { isolation: "guest", where: { kind: "any" }, command: "true", cpus: 1 };
  assert.equal(placeFleetJob({ ...job, memoryMiB: 1024 }, [ready]).memoryMiB, 1024);
  assert.equal(placeFleetJob({ ...job, memoryMiB: 2048 }, [ready]), undefined);
  assert.equal(placeFleetJob({ ...job, memoryMiB: 1024 }, [ready], [
    { provider: capabilities.id, cpus: 1, memoryMiB: 512 },
  ]), undefined);
  const pinned = { ...job, memoryMiB: 768, where: { kind: "provider", id: capabilities.id } };
  assert.equal(placeFleetJob(pinned, [ready], [{ provider: capabilities.id, cpus: 1, memoryMiB: 512 }]), undefined);
  assert.equal(placeFleetJob({ ...job, memoryMiB: 512 }, [{ ...ready, offer: { ...ready.offer, freeMemoryMiB: 511 } }]), undefined);
  for (const freeMemoryMiB of [null, "2048", NaN, Infinity, -1, 2048.5]) {
    assert.equal(parseOffer({ ...offer, freeMemoryMiB }).ok, false);
  }
});

test("a guest above the wasm limit is placed only where a native VM can run it", () => {
  const id = "SHA256:" + "a".repeat(64);
  const view = backends => ({ state: "ready",
    capabilities: { id, name: "big", backends, limits: { cores: 8, capacitySlots: 8, maxGuestMemoryMiB: 65_536 } },
    offer: { provider: id, freeCores: 8, freeSlots: 8, freeMemoryMiB: 60_000, freeGuestBudgetMiB: 65_536, at: 0 } });
  const wasm = { kind: "wasm" }, native = { kind: "native-vm" };
  const job = { isolation: "guest", where: { kind: "any" }, command: "true", memoryMiB: 32_768 };
  assert.equal(placeFleetJob(job, [view([wasm, native])]).memoryMiB, 32_768);
  assert.equal(placeFleetJob(job, [view([wasm])]), undefined);
  assert.equal(placeFleetJob({ ...job, backend: "wasm" }, [view([wasm, native])]), undefined);
  const mounted = { ...job, mounts: [{ export: "x", at: "/x", mode: "ro" }] };
  assert.equal(placeFleetJob(mounted, [view([wasm, native])]).memoryMiB, 32_768);
  assert.equal(placeFleetJob(mounted, [view([wasm])]), undefined);
  assert.equal(placeFleetJob({ ...job, memoryMiB: 2048, backend: "wasm" }, [view([wasm, native])]).memoryMiB, 2048);
});

test("impossible Wasm CPU and RAM shapes are refused before admission", async t => {
  const requested = [];
  const wasm = await providerFixture(t, {
    limits: { maxCpus: 8, maxMemoryMiB: 64 },
    startGuest: job => { requested.push(job.cpus); return {}; },
  });
  const rejected = await wasm.submit({ cpus: 8, memoryMiB: undefined });
  assert.equal(rejected.status, 400);
  assert.match(rejected.refusal.message, /72 MiB for CPU state alone/);
  assert.match(rejected.refusal.message, /at least 104 MiB total/);
  assert.deepEqual(requested, []);
  assert.equal(wasm.server.freeCores(), 8);

  const implicit = await wasm.submit({ cpus: undefined, memoryMiB: 64 });
  assert.equal(implicit.status, 200);
  assert.equal((await events(implicit)).at(-1).status, "done");
  assert.deepEqual(requested, [wasmCpuStateLimit(64)]);
  assert.equal(wasmCpuStateLimit(64), 3);
  assert.equal(wasmCpuStateLimit(103), 7);
  assert.equal(wasmCpuStateLimit(104), 8);
  const view = { state: "ready", ...await wasm.view() };
  const guest = { isolation: "guest", where: { kind: "any" }, command: "true", memoryMiB: 64 };
  assert.equal(placeFleetJob({ ...guest, cpus: 8 }, [view]), undefined);
  assert.equal(placeFleetJob({ ...guest, cpus: 1 }, [view]).cpus, 1);
  assert.match(wasmCpuStateRefusal(256, 2048), /2304 MiB for CPU state alone/);

  const native = { kind: "native-vm", cost: "native", hypervisor: "kvm", nativeLinuxImage: "b".repeat(64) };
  const dual = await providerFixture(t, {
    limits: { maxCpus: 16 }, guestBackends: [wasmBackend, native],
    startGuest: job => { requested.push(job.cpus); return { backend: native }; },
  });
  const dualView = { state: "ready", ...await dual.view() };
  const wide = { ...guest, cpus: 16, memoryMiB: 128 };
  assert.equal(placeFleetJob({ ...wide, backend: "wasm" }, [dualView]), undefined);
  assert.equal(placeFleetJob({ ...wide, backend: "native-vm" }, [dualView]).cpus, 16);
  assert.equal((await dual.submit({ ...wide, backend: "wasm" })).status, 400);
  assert.equal((await dual.submit({ ...guest, cpus: 8 })).status, 400, "64 MiB would use Wasm even on the dual provider");
  const accepted = await dual.submit({ ...wide, backend: "native-vm" });
  assert.equal(accepted.status, 200);
  assert.equal((await events(accepted)).at(-1).status, "done");
  assert.deepEqual(requested, [wasmCpuStateLimit(64), 16]);
});

test("typed workspace processes do not reserve guest RAM", { skip: process.platform === "win32", timeout: 10000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "fabric-process-budget-"));
  const finish = join(directory, "finish");
  const provider = await providerFixture(t, { directory, workspaces: { project: directory },
    startGuest: null, guestBackends: [], limits: { maxCpus: 4, concurrency: 2, maxMemoryMiB: 512, memoryBudgetMiB: 64 },
    cleanup: () => writeFile(finish, "done") });
  t.after(() => rm(directory, { recursive: true, force: true }));
  const job = { isolation: "process", where: { kind: "workspace", cwd: "/workspace/project" }, cpus: 1,
    command: process.execPath, args: ["-e", `
      console.log('ready');
      const timer = setInterval(() => {
        if (require('node:fs').existsSync('finish')) clearInterval(timer);
      }, 10);
    `] };
  const responses = await Promise.all([provider.submit(job, { kind: "jobs" }), provider.submit(job, { kind: "jobs" })]);
  assert.ok(responses.every(response => response.status === 200));
  const jobs = responses.map(events);
  assert.equal(provider.server.active.size, 2);
  assert.equal(provider.server.reservedMemoryMiB(), 0);
  assert.equal(provider.server.freeMemoryMiB(), 64);
  await writeFile(finish, "done");
  assert.ok((await Promise.all(jobs)).every(stream => stream.at(-1).status === "done" && stream.at(-1).exitCode === 0));
});

test("native and Wasm guest jobs share one budget while workspace jobs remain independent", { skip: process.platform === "win32", timeout: 10000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "fabric-typed-memory-"));
  const gates = new Map(), received = [];
  const backends = [wasmBackend, { kind: "native-vm", cost: "native", hypervisor: "kvm", nativeLinuxImage: "b".repeat(64) }];
  const provider = await providerFixture(t, { directory, workspaces: { project: directory },
    limits: { maxCpus: 4, concurrency: 4, maxMemoryMiB: 1024, memoryBudgetMiB: 512 }, guestBackends: backends,
    cleanup: () => { for (const gate of gates.values()) gate.resolve(); },
    startGuest: async job => {
      received.push(job.backend);
      const gate = Promise.withResolvers();
      gates.set(job.command, gate);
      await gate.promise;
      return { backend: backends.find(backend => backend.kind === job.backend) };
    },
  });
  t.after(() => rm(directory, { recursive: true, force: true }));
  const guest = backend => ({ command: backend, backend, memoryMiB: 512 });
  const native = await provider.submit(guest("native-vm"));
  assert.equal(native.status, 200);
  const nativeDone = events(native);
  assert.equal(provider.server.reservedMemoryMiB(), 512);
  const refused = await provider.submit(guest("wasm"));
  assert.equal(refused.status, 429);
  assert.ok(refused.refusal);
  assert.deepEqual(received, ["native-vm"]);
  const processResponse = await provider.submit({ isolation: "process", where: { kind: "workspace", cwd: "/workspace/project" },
    command: "/bin/sh", args: ["-c", "printf process"], cpus: 1 }, { kind: "jobs" });
  assert.equal(processResponse.status, 200);
  const outcome = (await events(processResponse)).at(-1);
  assert.equal(outcome.status, "done");
  assert.equal(outcome.receipt.kind, "process");
  assert.equal(provider.server.freeMemoryMiB(), 0);
  gates.get("native-vm").resolve();
  assert.equal((await nativeDone).at(-1).status, "done");
  assert.equal(provider.server.freeMemoryMiB(), 512);
  const wasm = await provider.submit(guest("wasm"));
  assert.equal(wasm.status, 200);
  const wasmDone = events(wasm);
  assert.equal(provider.server.reservedMemoryMiB(), 512);
  gates.get("wasm").resolve();
  assert.equal((await wasmDone).at(-1).status, "done");
  assert.deepEqual(received, ["native-vm", "wasm"]);
  assert.equal(provider.server.reservedMemoryMiB(), 0);
});


test("a constrained provider bases its default floor on the same memory limit as its budget", async t => {
  t.mock.method(os, "totalmem", () => 128 * 2 ** 30);
  t.mock.method(process, "constrainedMemory", () => 4 * 2 ** 30);
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const budget = providerMemoryBudget();
  assert.equal(budget, 3686);
  const provider = await providerFixture(t, {
    limits: { memoryBudgetMiB: budget }, readAvailableMemoryMiB: () => 4096,
  });
  assert.equal(defaultMemoryFloorMiB(), 1024);
  assert.equal(provider.server.freeGuestBudgetMiB(), budget);
  assert.equal((await provider.view()).offer.freeMemoryMiB, 3072);
  const admitted = await provider.submit({ memoryMiB: 256 });
  assert.equal(admitted.status, 200);
  assert.equal((await events(admitted)).at(-1).status, "done");

  const overridden = await providerFixture(t, {
    limits: { memoryBudgetMiB: budget, memoryFloorMiB: 4096 }, readAvailableMemoryMiB: () => 4096,
  });
  assert.equal((await overridden.view()).offer.freeMemoryMiB, 0);
  const refused = await overridden.submit({ memoryMiB: 256 });
  assert.equal(refused.status, 429);
  assert.match(refused.refusal.message, /4096 MiB floor/);
});

test("an unbooted sized root holds its full headroom across submitters", async t => {
  const done = Promise.withResolvers();
  const root = { sha256: "b".repeat(64), archiveBytes: 2048, imageBytes: 4096 };
  const provider = await providerFixture(t, {
    limits: { memoryFloorMiB: 0, maxMemoryMiB: 32768, memoryBudgetMiB: 65536 },
    readAvailableMemoryMiB: () => 24576,
    guestBackends: [{ kind: "native-vm", cost: "native", hypervisor: "kvm", nativeLinuxImage: "a".repeat(64) }],
    roots: { has: sha => sha === root.sha256, pinnedMiB: () => 0,
      offer: () => ({ cached: [root.sha256], stagingBytes: 0 }),
      acquire: () => ({ image: "fixture", receipt: { sha256: root.sha256, cache: "hit" }, async [Symbol.asyncDispose]() {} }) },
    cleanup: () => done.resolve(),
    startGuest: async () => { await done.promise; return {}; },
  });
  const job = { root, backend: "native-vm", cpus: 4, memoryMiB: 16384 };
  const first = await provider.submit(job);
  assert.equal(first.status, 200);
  const view = { state: "ready", ...await provider.view() };
  assert.equal(view.offer.freeMemoryMiB, 8192);
  assert.equal(placeFleetJob({ ...job, isolation: "guest", where: { kind: "any" }, command: "true" }, [view]), undefined);
  assert.equal((await provider.submit(job)).status, 429);
  done.resolve();
  await events(first);
  await released(provider.server, 24576);
});

test("GPU capacity constrains pinned and automatic offers and stale requests before dispatch", async t => {
  t.mock.method(os, "totalmem", () => 124544 * 1048576);
  t.mock.method(process, "constrainedMemory", () => 0);
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  let protectedMiB = 0, current = 0;
  const log = [];
  const provider = await providerFixture(t, {
    limits: { memoryFloorMiB: 6228, maxMemoryMiB: 82000, memoryBudgetMiB: 82000 },
    readAvailableMemoryMiB: () => 115000, protectedMemoryMiB: () => ({ current, peak: protectedMiB }),
    admissionLog: line => log.push(line),
    guestBackends: [{ kind: "native-vm", cost: "native", hypervisor: "kvm", nativeLinuxImage: "a".repeat(64) }],
    startGuest: () => assert.fail("overcommitted guest started"),
  });
  const stale = { state: "ready", ...await provider.view() };
  const job = { isolation: "guest", command: "true", cpus: 1, memoryMiB: 73808, where: { kind: "any" } };
  assert.ok(placeFleetJob(job, [stale]));
  protectedMiB = 102400;
  current = 102400;
  const guarded = { state: "ready", ...await provider.view() };
  assert.equal(guarded.offer.freeMemoryMiB, 15916);
  assert.equal(guarded.offer.freeGuestBudgetMiB, 82000, "no guest has reserved any of the declared budget");
  current = 0;
  assert.equal((await provider.view()).offer.freeMemoryMiB, 6372);
  assert.equal(placeFleetJob(job, [guarded]), undefined);
  assert.match(evaluateGuest(job, guarded, false).why, /^15916 MiB of live headroom above its memory floor/);
  const pinned = { ...job, where: { kind: "provider", id: guarded.capabilities.id } };
  assert.equal(placeFleetJob(pinned, [guarded]), undefined);
  const refused = await provider.submit(pinned);
  assert.equal(refused.status, 429);
  assert.match(refused.refusal.message, /102400 MiB protected/);
  assert.match(log[0], /refused requested=73808MiB.*protected=102400MiB/);
});

test("concurrent guests retain uncommitted growth after boot and pressure leaves the running job intact", async t => {
  const done = Promise.withResolvers(), booted = Promise.withResolvers();
  let available = 1792, resident = 0, pressure;
  const provider = await providerFixture(t, {
    limits: { memoryFloorMiB: 256, maxMemoryMiB: 2048, memoryBudgetMiB: 4096 },
    readAvailableMemoryMiB: () => available,
    admissionRefusal: () => pressure,
    cleanup: () => done.resolve(),
    startGuest: async (_, context) => {
      context.onResidentMemory(() => resident ? { residentMiB: resident, swappedMiB: 0 } : undefined);
      await context.onEvent({ type: "booted", backend: "wasm" });
      booted.resolve();
      await done.promise;
      return {};
    },
  });
  const replies = await Promise.all([provider.submit({ memoryMiB: 1024 }), provider.submit({ memoryMiB: 1024 })]);
  assert.deepEqual(replies.map(r => r.status).sort(), [200, 429]);
  await booted.promise;
  const { offer } = await provider.view();
  assert.equal(offer.freeGuestBudgetMiB, 3072);
  assert.equal(offer.freeMemoryMiB, 512);
  available -= 384;
  resident = 384;
  assert.equal((await provider.view()).offer.freeMemoryMiB, 512);
  available -= 256;
  assert.equal((await provider.submit({ memoryMiB: 512 })).status, 429);
  pressure = "sustained CPU load";
  const paused = await provider.view();
  assert.equal(paused.offer.freeSlots, 0);
  assert.equal(paused.capabilities.unavailable[0].why, pressure);
  assert.equal((await provider.submit({ memoryMiB: 64 })).refusal.message, pressure);
  assert.equal(provider.server.reservedMemoryMiB(), 1024);
  pressure = undefined;
  done.resolve();
  assert.equal((await events(replies.find(r => r.status === 200))).at(-1).status, "done");
  assert.equal(provider.server.reservedMemoryMiB(), 0);
});

/** A provider whose guests hold what `use` says and whose host has `total` MiB, on a clock the test moves. */
async function measuredProvider(t, { total, floor = 1024, budget, reading = () => true }) {
  let clock = Math.ceil(performance.now()), other = 0;
  t.mock.method(performance, "now", () => clock);
  const use = new Map(), swapped = new Map(), gates = new Map(), streams = new Map();
  const available = () => total - other - [...use].reduce((sum, [name, mib]) => sum + mib - (swapped.get(name) ?? 0), 0);
  const provider = await providerFixture(t, {
    limits: { maxCpus: 1, cpuBudget: 64, concurrency: 64, maxMemoryMiB: budget, memoryBudgetMiB: budget, memoryFloorMiB: floor },
    guestBackends: [{ kind: "native-vm", cost: "native", hypervisor: "kvm", nativeLinuxImage: "a".repeat(64) }],
    readAvailableMemoryMiB: () => reading() ? available() : undefined,
    cleanup: () => { for (const gate of gates.values()) gate.resolve(); },
    startGuest: async ({ command }, { signal, onResidentMemory }) => {
      const gate = Promise.withResolvers();
      gates.set(command, gate);
      use.set(command, 256);
      onResidentMemory(() => {
        const swappedMiB = swapped.get(command) ?? 0;
        return reading(command) && use.has(command) ? { residentMiB: use.get(command) - swappedMiB, swappedMiB } : undefined;
      });
      signal.addEventListener("abort", () => gate.reject(signal.reason), { once: true });
      try { await gate.promise; } finally { use.delete(command); }
      return {};
    },
  });
  const watch = seconds => {
    for (let i = 0; i < seconds; i++) { clock += 1000; provider.server.watchMemory(); }
  };
  return { ...provider, use, swapped, available, watch, setOther: mib => { other = mib; },
    free: () => provider.server.memoryOffer(),
    async start(command, memoryMiB) {
      const response = await provider.submit({ command, memoryMiB, cpus: 1 });
      if (response.status === 200) {
        streams.set(command, events(response));
        while (!use.has(command)) await new Promise(resolve => setImmediate(resolve));
      }
      return response;
    },
    ended: command => streams.get(command).then(stream => stream.at(-1)),
    end: command => gates.get(command).resolve(),
    async finish() {
      for (const gate of gates.values()) gate.resolve();
      await Promise.all(streams.values());
    } };
}

test("a standing guest counts by its recent peak, so ordinary guests fit beside it", { timeout: 10_000 }, async t => {
  const host = await measuredProvider(t, { total: 121_000, budget: 112_000, floor: 6_000 });
  assert.equal((await host.start("standing", 96_000)).status, 200);
  host.use.set("standing", 20_000);
  host.watch(299);
  assert.equal(host.free().freeGuestBudgetMiB, 16_000, "it counts in full for its first five minutes");
  assert.equal((await host.start("early", 24_576)).status, 429);
  host.watch(2);
  // 20,000 MiB of peak and a quarter of its declaration.
  assert.equal(host.free().freeGuestBudgetMiB, 112_000 - 44_000);
  assert.equal((await host.start("beside", 24_576)).status, 200);
  assert.equal((await host.start("second", 24_576)).status, 200);
  assert.match((await host.start("third", 24_576)).refusal.message, /unreserved guest memory/);
  host.use.set("standing", 40_000);
  host.watch(1);
  assert.equal(host.free().freeMemoryMiB, 0, "growth counts at its first reading");
  host.use.set("standing", 5_000);
  host.watch(299);
  assert.equal(host.free().freeMemoryMiB, 0, "the peak holds for five minutes");
  host.watch(2);
  assert.ok(host.free().freeMemoryMiB > 24_576);
  await host.finish();
});

test("page cache a guest never gives back keeps counting", { timeout: 10_000 }, async t => {
  const host = await measuredProvider(t, { total: 60_000, budget: 50_000 });
  assert.equal((await host.start("caches", 40_000)).status, 200);
  host.use.set("caches", 39_000);
  host.watch(1_200);
  assert.equal(host.free().freeGuestBudgetMiB, 10_000);
  await host.finish();
});

test("memory the host swapped out still counts as the guest's", { timeout: 10_000 }, async t => {
  const host = await measuredProvider(t, { total: 60_000, budget: 50_000 });
  assert.equal((await host.start("swapped", 40_000)).status, 200);
  host.use.set("swapped", 20_000);
  host.swapped.set("swapped", 15_000);
  host.watch(301);
  assert.equal(host.free().freeGuestBudgetMiB, 50_000 - 30_000);
  // 5,000 MiB are resident. The other 15,000 and the headroom can still come back.
  assert.equal(host.free().freeMemoryMiB, Math.min(20_000, host.available() - 25_000 - 1_024));
  await host.finish();
});

test("a borrower stops being one when every declaration fits again", { timeout: 10_000 }, async t => {
  const host = await measuredProvider(t, { total: 60_000, budget: 50_000, floor: 4_000 });
  assert.equal((await host.start("standing", 40_000)).status, 200);
  host.watch(301);
  assert.equal((await host.start("borrows", 16_000)).status, 200);
  host.end("standing");
  await host.ended("standing");
  host.watch(1);
  host.setOther(58_500);
  host.watch(30);
  assert.equal(host.use.has("borrows"), true);
  await host.finish();
});

test("declarations stop at twice the memory budget", { timeout: 10_000 }, async t => {
  const host = await measuredProvider(t, { total: 60_000, budget: 20_000 });
  for (let i = 0; i < 4; i++) {
    assert.equal((await host.start(`idle ${i}`, 10_000)).status, 200, `guest ${i}`);
    host.watch(301);
  }
  assert.equal(host.server.reservedMemoryMiB(), 40_000);
  assert.equal(host.free().freeGuestBudgetMiB, 0);
  await host.finish();
});

test("a missing or late reading counts the guest in full, and needs a new window", { timeout: 10_000 }, async t => {
  let readable = true;
  const host = await measuredProvider(t, { total: 60_000, budget: 40_000, reading: command => command === undefined || readable });
  assert.equal((await host.start("guest", 32_000)).status, 200);
  host.watch(301);
  assert.equal(host.free().freeGuestBudgetMiB, 40_000 - 8_256);
  readable = false;
  host.watch(1);
  assert.equal(host.free().freeGuestBudgetMiB, 8_000);
  readable = true;
  host.watch(299);
  assert.equal(host.free().freeGuestBudgetMiB, 8_000);
  host.watch(2);
  assert.equal(host.free().freeGuestBudgetMiB, 31_744);
  t.mock.method(performance, "now", (now => () => now + 6_000)(performance.now()));
  assert.equal(host.free().freeGuestBudgetMiB, 8_000, "the provider stopped reading");
  await host.finish();
});

test("when guests grow together the newest borrower goes first, one at a time, and a guest that fitted stays", { timeout: 10_000 }, async t => {
  const host = await measuredProvider(t, { total: 60_000, budget: 50_000, floor: 4_000 });
  assert.equal((await host.start("standing", 40_000)).status, 200);
  host.watch(301);
  for (const name of ["older", "newer"]) assert.equal((await host.start(name, 16_000)).status, 200, name);
  host.use.set("standing", 30_000);
  host.use.set("older", 14_000);
  host.use.set("newer", 13_900);
  assert.equal(host.available(), 2_100);
  host.watch(1);
  assert.equal(host.server.active.size, 3, "nothing ends above half the floor");
  host.use.set("standing", 30_200);
  host.watch(1);
  const lost = await host.ended("newer");
  assert.equal(lost.status, "lost");
  assert.match(lost.reason, /host had 1900 MiB of memory left/);
  assert.equal(host.use.has("older"), true, "one guest gave enough back");
  host.use.set("standing", 40_000);
  host.setOther(5_000);
  host.watch(1);
  assert.equal(host.use.has("older"), true, "the last one gets five seconds to give its memory back");
  host.watch(5);
  assert.match((await host.ended("older")).reason, /1000 MiB of memory left/);
  host.setOther(19_500);
  host.watch(30);
  assert.equal(host.use.has("standing"), true, "other work on the host cannot end a guest whose declaration fitted");
  assert.equal((await host.start("refused", 256)).status, 429);
  await host.finish();
});

test("an unreadable host admits nothing and ends nothing", { timeout: 10_000 }, async t => {
  let readable = true;
  const host = await measuredProvider(t, { total: 60_000, budget: 50_000, reading: command => command !== undefined || readable });
  assert.equal((await host.start("standing", 40_000)).status, 200);
  host.watch(301);
  assert.equal((await host.start("borrows", 20_000)).status, 200);
  readable = false;
  host.watch(10);
  assert.equal(host.server.active.size, 2);
  assert.match((await host.start("blind", 256)).refusal.message, /Unknown available host memory/);
  await host.finish();
});
