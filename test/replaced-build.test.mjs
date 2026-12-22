// What a provider build does about the older build it replaced, and the older build about its replacement.
import "./private-home.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { openGuestRoots } from "@fabric/provider/guest-roots";
import { LocalMemberScopes, MemberStore } from "@fabric/provider/membership-store";
import { spanStreams } from "../packages/provider/src/span-streams.ts";
import { providerFixture } from "./provider-fixture.mjs";

const id = digit => `SHA256:${digit.repeat(64)}`;

async function directory(t) {
  // Root images need a disk, and the ambient temporary directory can be memory.
  const path = await mkdtemp(join(process.cwd(), ".replaced-build-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test("jobs of a replaced build count against the new build until they end", async t => {
  const holding = (jobs, cpus, memoryMiB, growthMiB = 0, declaredMiB = memoryMiB, declaredGrowthMiB = growthMiB) =>
    ({ jobs, cpus, memoryMiB, declaredMiB, growthMiB, declaredGrowthMiB });
  const none = holding(0, 0, 0);
  let held = none;
  const { server } = await providerFixture(t, { heldElsewhere: () => held, readAvailableMemoryMiB: () => 100_000,
    limits: { maxCpus: 4, maxMemoryMiB: 1024, memoryBudgetMiB: 1024, memoryFloorMiB: 0, concurrency: 3 } });
  const offer = () => ({ slots: server.freeSlots(), cores: server.freeCores(), memory: server.freeGuestBudgetMiB() });
  assert.deepEqual(offer(), { slots: 3, cores: 4, memory: 1024 });
  held = holding(2, 3, 768);
  assert.deepEqual(offer(), { slots: 1, cores: 1, memory: 256 });
  held = holding(3, 3, 768);
  assert.equal(server.freeSlots(), 0);
  held = holding(1, 1, 64, 99_900);
  assert.equal(server.freeMemoryMiB(), 100, "memory the old guest has not touched yet is not offered twice");
  held = holding(1, 1, 256, 0, 1024, 768);
  assert.equal(offer().memory, 768, "a guest the old build has measured counts by its use");
  held = holding(1, 1, 256, 0, 2048, 1792);
  assert.equal(offer().memory, 0, "what the guests of both builds declare stays within twice the budget");
  held = none;
  assert.deepEqual(offer(), { slots: 3, cores: 4, memory: 1024 });
});

test("an update during a Span's replacement on a full machine admits one more Span member, and only once one has ended", async t => {
  const span = generations => ({ jobs: generations, cpus: 4 * generations, memoryMiB: 256 * generations, declaredMiB: 256 * generations,
    growthMiB: 0, declaredGrowthMiB: 0 });
  // The old build holds a Span member as wide as the machine and the replacement it admitted beside it.
  let held = span(2);
  const stop = Promise.withResolvers(), jobs = [];
  const provider = await providerFixture(t, { heldElsewhere: () => held, idleCores: () => 0, readAvailableMemoryMiB: () => 100_000,
    limits: { maxCpus: 4, cpuBudget: 4, maxMemoryMiB: 1024, memoryBudgetMiB: 1024, memoryFloorMiB: 0, concurrency: 8 },
    connectSpanPeer: async () => assert.fail("one member needs no peer"),
    cleanup: () => stop.resolve(),
    startGuest: async () => { await stop.promise; return {}; },
  });
  const client = provider.client();
  const member = () => {
    const job = randomUUID(), admitted = Promise.withResolvers();
    const ended = client.submit(provider.address, { kind: "guest", id: job, grant: provider.token, mountGrants: [], stdin: true,
      job: { isolation: "guest", where: { kind: "any" }, command: "agent", cpus: 4, memoryMiB: 256 },
      span: { jobs: [{ provider: provider.key.id, job }], agentBytes: 1 },
    }, { signal: t.signal, settle: true, onEvent() {}, onAdmitted: () => admitted.resolve("admitted") });
    jobs.push(ended);
    return Promise.race([admitted.promise, ended.then(result => result.refused.message)]);
  };
  assert.match(await member(), /0 free cores/, "the guests of both builds stay within twice the cores");
  // Either generation ends: the old Span with its last job, or the replacement because its origin was replaced as it opened.
  held = span(1);
  assert.equal(provider.server.freeCores(), 0);
  assert.match((await provider.submit({ cpus: 1, memoryMiB: 128 })).refusal.message, /0 free cores/, "other guests still need idle cores");
  assert.equal(await member(), "admitted");
  assert.match(await member(), /0 free cores/);
  // The old build has ended, so the new one can replace the Span that is now its own.
  held = span(0);
  assert.equal(await member(), "admitted");
  stop.resolve();
  await Promise.all(jobs);
  assert.equal(provider.server.freeCores(), 4);
});

test("only one build writes membership, and the other reads what it wrote", async t => {
  const home = await directory(t);
  const file = join(home, "authority.json"), scopes = join(home, "local-scopes.json");
  const old = await MemberStore.open(file, id("a"), "lab");
  const next = await MemberStore.open(file, id("a"), "lab");
  const join_ = async (store, member) => store.join(await store.invite(["guest-jobs"]), "lab", { id: member, name: "m", url: "https://127.0.0.1:1" });
  const last = join_(old, id("b"));
  await last;
  await old.freeze();
  await next.refresh();
  assert.deepEqual(next.providers().map(member => member.id), [id("b")]);
  await assert.rejects(old.invite(["guest-jobs"]), { status: 503 });
  await next.revoke(id("b"));
  await old.refresh();
  assert.deepEqual(old.providers(), [], "a removal reaches the mounts of the old build");
  await join_(next, id("c"));
  await old.thaw();
  await join_(old, id("d"));
  assert.deepEqual(old.providers().map(member => member.id), [id("c"), id("d")]);

  const local = await LocalMemberScopes.open(scopes), other = await LocalMemberScopes.open(scopes);
  await local.freeze();
  await assert.rejects(local.setWorkspaceAccess(id("b"), true), { status: 503 });
  await other.setWorkspaceAccess(id("b"), true);
  await local.thaw();
  assert.equal(local.allows(id("b"), "workspace-commands"), true);
});

test("a new build leaves the uploads and root images its older build still uses", async t => {
  const store = await directory(t);
  const older = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  t.after(() => older.kill("SIGKILL"));
  const gone = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await once(gone, "exit");
  for (const name of [`.upload-${older.pid}`, `.upload-${gone.pid}`, ".upload"]) await mkdir(join(store, name));
  const used = "1".repeat(64), idle = "2".repeat(64), late = "3".repeat(64);
  for (const digest of [used, idle]) await writeFile(join(store, digest), Buffer.alloc(8192));
  const roots = await openGuestRoots(store, {}, { floor: 0, inUseElsewhere: digest => digest === used, freeBytes: () => 0 });
  assert.deepEqual((await readdir(store)).filter(name => name.startsWith(".upload")), [`.upload-${older.pid}`]);
  await writeFile(join(store, late), Buffer.alloc(8192));
  await roots.refresh();
  assert.deepEqual([...roots.offer().cached].sort(), [used, idle, late]);
  await roots.reclaimDisk(1, t.signal);
  assert.deepEqual((await readdir(store)).filter(name => /^\d/.test(name)), [used]);
});

test("a Span whose members have not linked to a replaced origin fails at once", async t => {
  const jobs = ["a", "b"].map(digit => ({ provider: id(digit), job: `${digit.repeat(8)}-0000-4000-8000-000000000000` }));
  const spans = spanStreams(id("a"), () => assert.fail("an origin dials no member"));
  const opening = new AbortController(), alone = new AbortController();
  t.after(() => { for (const controller of [opening, alone]) controller.abort(); });
  spans.add({ agentBytes: 1, jobs, wire: 1 }, jobs[0].job, id("c"), opening, () => {});
  const single = { ...jobs[0], job: "c".repeat(8) + "-0000-4000-8000-000000000000" };
  spans.add({ agentBytes: 1, jobs: [single] }, single.job, id("c"), alone, () => {});
  await new Promise(setImmediate);
  spans.replaced();
  assert.equal(opening.signal.aborted, true);
  assert.match(String(opening.signal.reason), /updated while the Span was opening/);
  assert.equal(alone.signal.aborted, false, "a Span that is already linked continues");
});
