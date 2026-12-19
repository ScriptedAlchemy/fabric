import "./private-home.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { placeFleetJob } from "@fabric/client/provider-pool";
import { guestRootHeader, rootRdmaHeader } from "@fabric/contract";
import { membershipWire } from "@fabric/contract/membership";
import { quietCommand, quietState } from "../packages/cli/src/quiet.ts";
import { machineStatus } from "../packages/cli/src/status.ts";
import { UsageError } from "../packages/cli/src/usage.ts";
import { events, providerFixture, wasmBackend } from "./provider-fixture.mjs";

const native = { kind: "native-vm", cost: "native", hypervisor: "kvm", nativeLinuxImage: "a".repeat(64) };

async function setup(t) {
  const home = await mkdtemp(join(tmpdir(), "fabric-quiet-"));
  const previous = process.env.FABRIC_HOME;
  process.env.FABRIC_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.FABRIC_HOME;
    else process.env.FABRIC_HOME = previous;
    await rm(home, { recursive: true, force: true });
  });
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2030, 0, 1) });
  const log = t.mock.method(console, "log", () => {});
  async function quiet(...args) {
    assert.equal(await quietCommand(args), 0);
    return log.mock.calls.at(-1).arguments[0];
  }
  return { home, quiet };
}

test("quiet stores a private deadline, rejects invalid replacements and lets off clear damaged state", async t => {
  const { home, quiet } = await setup(t);
  assert.match(await quiet("status"), /off/);
  assert.deepEqual(await readdir(home), []);
  assert.match(await quiet("30m"), /2030-01-01T00:30:00.000Z/);
  const files = await readdir(home);
  assert.equal(files.length, 1);
  const file = join(home, files[0]);
  assert.equal((await stat(file)).mode & 0o077, 0);
  for (const args of [["0"], ["-1m"], ["30x"], ["off", "30m"], ["99999999h"]]) {
    await assert.rejects(quietCommand(args), UsageError);
  }
  assert.match(await quiet("status"), /2030-01-01T00:30:00.000Z/);
  await chmod(file, 0o644);
  await assert.rejects(quiet("status"), /private quiet state/);
  assert.match(quietState(home).reason, /paused/);
  await quiet("1h");
  assert.match(await quiet("status"), /2030-01-01T01:00:00.000Z/);
  await writeFile(file, "invalid");
  assert.match(quietState(home).reason, /paused/);
  assert.match(await quiet("off"), /off/);
  assert.match(await quiet("off"), /off/);
  assert.deepEqual(await readdir(home), []);
});

test("quiet withdraws offers and refuses new peer jobs while a running guest finishes", async t => {
  const { home, quiet } = await setup(t);
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  const runs = [];
  let disks = 0;
  const provider = await providerFixture(t, {
    admissionRefusal: () => quietState(home)?.reason,
    guestBackends: [wasmBackend, native], workspaces: { project: home },
    allowGuestNetwork: true, nativeDirectNetwork: false,
    workDisks: { allocate() { disks++; throw new Error("unexpected work disk"); } },
    cleanup: () => finish.resolve(),
    async startGuest({ command }) {
      runs.push(command);
      started.resolve();
      await finish.promise;
      return {};
    },
  });
  const view = async () => ({ state: "ready", ...membershipWire.view(Buffer.from(JSON.stringify(await provider.view()))) });
  const job = { isolation: "guest", where: { kind: "any" }, command: "work", backend: "wasm", memoryMiB: 128 };
  const workspace = { isolation: "process", where: { kind: "workspace", cwd: "/workspace/project" }, command: "/bin/sh", args: ["-c", "exit 0"] };
  const initial = await view();
  assert.ok(placeFleetJob(job, [initial]));
  const first = await provider.submit({ ...job, command: "first" });
  assert.equal(first.status, 200);
  await started.promise;
  await quiet("30m");
  const paused = await view();
  const status = machineStatus(paused);
  assert.deepEqual([status.freeCores, status.freeSlots], [0, 0]);
  assert.deepEqual(status.backends, []);
  assert.ok(initial.capabilities.nativeNetworkRefusal);
  assert.equal(paused.capabilities.nativeNetworkRefusal, undefined);
  assert.deepEqual(status.unavailable.map(entry => entry.kind), ["wasm", "native-vm", "process"]);
  for (const entry of status.unavailable) assert.match(entry.why, /quiet until 2030-01-01T00:30:00\.000Z/);
  assert.equal(placeFleetJob(job, [paused]), undefined);
  const other = provider.client();
  for (const result of [
    await provider.submit(job),
    await provider.submit({ ...job, backend: "native-vm" }, { client: other }),
    await provider.submit(workspace, { kind: "workspace-commands" }),
  ]) {
    assert.equal(result.status, 429);
    assert.equal(result.refusal.name, "Busy");
    assert.equal(result.refusal.message, status.unavailable[0].why);
  }
  assert.equal(disks, 0);
  assert.equal(provider.server.reservedMemoryMiB(), 128);
  assert.deepEqual(runs, ["first"]);
  finish.resolve();
  assert.equal((await events(first)).at(-1).status, "done");
  t.mock.timers.tick(1_799_999);
  assert.equal((await provider.submit(job)).status, 429);
  t.mock.timers.tick(1);
  assert.match(await quiet("status"), /off/);
  const resumed = await view();
  assert.deepEqual(resumed.capabilities, initial.capabilities);
  assert.equal(resumed.offer.freeSlots, initial.offer.freeSlots);
  assert.ok(placeFleetJob(job, [resumed]));
  assert.equal((await events(await provider.submit(job, { client: other }))).at(-1).status, "done");
  assert.deepEqual(runs, ["first", "work"]);
  await quiet("1h");
  assert.equal((await provider.submit(job)).status, 429);
  await quiet("off");
  assert.equal((await events(await provider.submit(workspace, { kind: "workspace-commands" }))).at(-1).status, "done");
});

test("quiet leaves cancellation and reservation cleanup available to the submitting session", async t => {
  const { home, quiet } = await setup(t);
  const started = Promise.withResolvers();
  const provider = await providerFixture(t, {
    admissionRefusal: () => quietState(home)?.reason,
    async startGuest(_job, { signal }) {
      started.resolve();
      await once(signal, "abort");
      return { signal: "SIGTERM" };
    },
  });
  const running = await provider.submit({}, { settle: true });
  assert.equal(running.status, 200);
  await started.promise;
  await quiet("1h");
  running.cancel(new Error("stop"));
  assert.equal((await events(running)).at(-1).status, "killed");
  assert.equal(provider.server.reservedMemoryMiB(), 0);
  assert.equal((await provider.submit()).status, 429);
});

test("a provider starting during quiet refuses root builds before staging", async t => {
  const { home, quiet } = await setup(t);
  await quiet("30m");
  let builds = 0;
  const provider = await providerFixture(t, {
    admissionRefusal: () => quietState(home)?.reason,
    guestBackends: [native], limits: { maxMemoryMiB: 2048, memoryBudgetMiB: 2048 },
    roots: { has: () => false, pinnedMiB: () => 0, stageRdma() { builds++; return { status: "fallback" }; } },
  });
  const stage = () => provider.request(`/v1/guest-roots/${provider.key.id}/${randomUUID()}`, {
    method: "POST", headers: {
      [guestRootHeader]: JSON.stringify({ sha256: "b".repeat(64), archiveBytes: 16, imageBytes: 4096 }),
      [rootRdmaHeader]: JSON.stringify({ links: [{ sender: "10.0.0.1", receiver: "10.0.0.2" }] }),
    },
  });
  const refused = await stage();
  assert.equal(refused.status, 429);
  assert.match((await refused.json()).reason.providers[0].why, /quiet until/);
  assert.equal(builds, 0);
  await quiet("off");
  const resumed = await stage();
  assert.equal(resumed.status, 200);
  assert.deepEqual(await resumed.json(), { status: "fallback" });
  assert.equal(builds, 1);
});
