import "./private-home.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import test from "node:test";
import { WorkDiskRefused, WorkDiskUnsupported } from "@fabric/guest/work-disk";
import { openGuestRoots } from "@fabric/provider/guest-roots";
import { events, providerFixture, wasmBackend } from "./provider-fixture.mjs";

const nativeBackend = { kind: "native-vm", cost: "native", hypervisor: "kvm", nativeLinuxImage: "a".repeat(64) };

async function workDisks(t) {
  const directory = await mkdtemp(join(tmpdir(), "fabric-provider-work-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const made = [];
  let gate, refuse, cancelled;
  return { directory, made,
    hold() {
      gate = Promise.withResolvers();
      cancelled = Promise.withResolvers();
      return { release: gate.resolve, fail: gate.reject, cancelled: cancelled.promise };
    },
    refuseNext(error) { refuse = error; },
    async allocate(signal) {
      const refusal = refuse;
      refuse = undefined;
      if (refusal) throw refusal;
      if (gate) {
        signal.addEventListener("abort", () => cancelled.resolve(signal.reason), { once: true });
        await gate.promise;
      }
      const disk = { path: join(directory, `${randomUUID()}.img`), bytes: 4096, filesystem: { madeBy: "host", uuid: randomUUID() } };
      await writeFile(disk.path, Buffer.alloc(4096));
      made.push({ disk, aborted: signal.aborted });
      return disk;
    } };
}

async function emptied(directory) {
  while ((await readdir(directory)).length) await nextTurn();
}

test("a native guest job has its work disk before it is admitted, and the provider removes it when the job ends", async t => {
  const disks = await workDisks(t);
  const seen = [];
  const provider = await providerFixture(t, { workDisks: disks, guestBackends: [wasmBackend, nativeBackend],
    startGuest(job) {
      seen.push({ command: job.command, disk: job.workDisk, present: job.workDisk ? existsSync(job.workDisk.path) : undefined });
      return job.backend === "wasm" ? {} : { backend: nativeBackend };
    } });
  const native = await provider.submit({ command: "native" });
  assert.equal(native.status, 200);
  assert.equal((await events(native)).at(-1).status, "done");
  assert.deepEqual(seen, [{ command: "native", disk: disks.made[0].disk, present: true }]);
  await emptied(disks.directory);

  assert.equal((await events(await provider.submit({ command: "pinned", backend: "wasm" }))).at(-1).status, "done");
  assert.deepEqual(seen.slice(1), [{ command: "pinned", disk: undefined, present: undefined }]);
  assert.equal(disks.made.length, 1);
});

test("a job whose work disk cannot be made is refused before admission, pinned or not, and never runs in the Wasm guest", async t => {
  const disks = await workDisks(t);
  const started = [];
  const provider = await providerFixture(t, { workDisks: disks, guestBackends: [wasmBackend, nativeBackend], limits: { concurrency: 1 },
    startGuest(job) {
      started.push([job.command, job.backend]);
      return job.backend === "wasm" ? {} : { backend: nativeBackend };
    } });
  const failures = [
    [() => new WorkDiskRefused(8 * 2 ** 30, 2 ** 30), 429, "Busy", /work disk needs 8589934592 bytes of disk space, with 1073741824 available/],
    [() => new WorkDiskUnsupported("Native guests keep their files on a local disk. /dev/shm/home is on tmpfs"),
      503, "WorkDiskUnavailable", /keep their files on a local disk/],
    [() => new Error("mkfs.ext4 failed"), 500, "Error", /mkfs\.ext4 failed/],
  ];
  for (const [failure, status, name, message] of failures) {
    for (const backend of [undefined, "native-vm"]) {
      disks.refuseNext(failure());
      const refused = await provider.submit({ command: "refused", ...(backend && { backend }) });
      assert.equal(refused.status, status, `${name} ${backend}`);
      assert.equal(refused.refusal.name, name);
      assert.match(refused.refusal.message, message);
    }
  }
  assert.deepEqual(started, [], "a refused job starts no guest, in a native VM or in Wasm");
  assert.deepEqual(await readdir(disks.directory), []);
  assert.equal(provider.server.freeSlots(), 1, "each refusal released the provider's one job slot");

  disks.refuseNext(new WorkDiskUnsupported("no local disk"));
  assert.equal((await events(await provider.submit({ command: "portable", backend: "wasm" }))).at(-1).status, "done");
  assert.deepEqual(started, [["portable", "wasm"]]);
  assert.equal((await provider.submit({ command: "refused" })).status, 503);

  const next = await provider.submit({ command: "fits" });
  assert.equal(next.status, 200);
  assert.equal((await events(next)).at(-1).status, "done");
  assert.deepEqual(started.at(-1), ["fits", undefined]);
});

test("a submitter that leaves while its work disk is being made gets no job, and the disk is removed", async t => {
  const disks = await workDisks(t);
  let started = 0;
  const provider = await providerFixture(t, { workDisks: disks, guestBackends: [wasmBackend, nativeBackend], limits: { concurrency: 1 },
    startGuest() {
      started++;
      return { backend: nativeBackend };
    } });
  const held = disks.hold();
  const controller = new AbortController();
  const left = new Error("the submitter left");
  const leaving = provider.client().submit(provider.address, { kind: "guest", id: randomUUID(), grant: provider.token, mountGrants: [],
    job: { isolation: "guest", where: { kind: "any" }, command: "abandoned", cpus: 1, memoryMiB: 512 } }, { signal: controller.signal });
  while (provider.server.freeSlots() !== 0) await nextTurn();
  controller.abort(left);
  await assert.rejects(leaving, left);
  await held.cancelled;
  held.release();
  while (disks.made.length !== 1) await nextTurn();
  await emptied(disks.directory);
  while (provider.server.freeSlots() !== 1) await nextTurn();
  assert.equal(started, 0);
  disks.hold().release();
  assert.equal((await events(await provider.submit({ command: "after" }))).at(-1).status, "done");
  assert.equal(started, 1);
});

test("a guest that fails to start, or is cancelled while it runs, leaves no work disk", async t => {
  const disks = await workDisks(t);
  const running = Promise.withResolvers();
  const provider = await providerFixture(t, { workDisks: disks, guestBackends: [wasmBackend, nativeBackend],
    async startGuest(job, { signal }) {
      if (job.command === "broken") throw new Error("the VM did not boot");
      running.resolve();
      await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      return { backend: nativeBackend };
    } });
  const broken = (await events(await provider.submit({ command: "broken" }))).at(-1);
  assert.equal(broken.status, "lost");
  assert.match(broken.reason, /the VM did not boot/);
  await emptied(disks.directory);

  const cancelled = await provider.submit({ command: "long" }, { settle: true });
  await running.promise;
  assert.equal((await readdir(disks.directory)).length, 1);
  cancelled.cancel(new Error("cancelled by the test"));
  await events(cancelled);
  await emptied(disks.directory);
  assert.equal(disks.made.length, 2);
});

test("a job whose deadline passes while its work disk is made is refused for that reason and starts no guest", async t => {
  const disks = await workDisks(t);
  const storage = join(disks.directory, "roots");
  await mkdir(storage);
  const root = { sha256: "b".repeat(64), archiveBytes: 2048, imageBytes: 4096 };
  await writeFile(join(storage, root.sha256), Buffer.alloc(root.imageBytes));
  const roots = await openGuestRoots(storage, {}, { floor: 0 });
  const diskContents = async () => (await readdir(disks.directory)).filter(name => name.endsWith(".img"));
  let started = 0;
  const provider = await providerFixture(t, { roots, workDisks: disks, guestBackends: [wasmBackend, nativeBackend], limits: { concurrency: 1 },
    startGuest() {
      started++;
      return { backend: nativeBackend };
    } });
  const endings = {
    "after deadline with WorkDiskRefused": held => held.fail(new WorkDiskRefused(16 * 2 ** 20, 0)),
    "after deadline with WorkDiskUnsupported": held => held.fail(new WorkDiskUnsupported("no disk")),
    "with the deadline's own reason": (held, reason) => held.fail(reason),
    "as an aborted child process": held => held.fail(Object.assign(new Error("The operation was aborted"), { name: "AbortError", code: "ABORT_ERR" })),
    "with an error of its own": held => held.fail(new Error("fallocate: Interrupted system call")),
    "late, with a disk": held => held.release(),
  };
  for (const [ending, end] of Object.entries(endings)) {
    const held = disks.hold();
    const submitted = provider.submit({ command: "late", timeoutMs: 20, root });
    end(held, await held.cancelled);
    const refused = await submitted;
    assert.equal(refused.status, 503, ending);
    assert.equal(refused.refusal.name, "WorkDiskTimeout", ending);
    assert.match(refused.refusal.message, /0\.02 s deadline passed while this provider prepared its work disk/, ending);
    while ((await diskContents()).length) await nextTurn();
    while (provider.server.freeSlots() !== 1) await nextTurn();
  }
  assert.equal(started, 0, "no guest starts for a job that was never admitted");

  await roots.reclaimDisk(Number.MAX_SAFE_INTEGER, t.signal);
  assert.deepEqual(await readdir(storage), [], "deadlines release their root leases");
  disks.hold().release();
  const next = await provider.submit({ command: "after" });
  assert.equal(next.status, 200);
  assert.equal((await events(next)).at(-1).status, "done");
  assert.equal(started, 1);
});
