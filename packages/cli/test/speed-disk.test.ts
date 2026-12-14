import assert from "node:assert/strict";
import { lstat, mkdtemp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { hostResources, measureDiskWrite } from "../src/speed-host.ts";

const memory = process.platform === "linux" && await lstat("/dev/shm").then(() => true, () => false);

test("a later disk write error invalidates the sample instead of reporting the earlier rate", async () => {
  const calls: boolean[] = [];
  let clock = 0;
  const result = await measureDiskWrite(1024, async first => {
    calls.push(first);
    clock += 100;
    if (!first) throw new Error("disk full during second chunk");
  }, new AbortController().signal, () => clock);
  assert.deepEqual(calls, [true, false]);
  assert.deepEqual(result, { status: "failed", reason: "disk full during second chunk" });
  assert.equal("bytes" in result, false);
  assert.equal("value" in result, false);
});

test("a disk write stopped by its budget reports only complete chunks", async () => {
  let clock = 0, calls = 0;
  const result = await measureDiskWrite(1024, async first => {
    assert.equal(first, true);
    calls++;
    clock = 21_000;
  }, new AbortController().signal, () => clock);
  assert.equal(calls, 1);
  assert.deepEqual(result, { status: "measured", bytes: 256 * 1024 * 1024, unit: "MiB/s", value: 256 * 1000 / 21_000 });
});

test("cancellation after a completed disk chunk does not publish a partial sample", async () => {
  const controller = new AbortController(), reason = new Error("stop benchmark");
  let calls = 0;
  await assert.rejects(measureDiskWrite(512, async () => {
    calls++;
    controller.abort(reason);
  }, controller.signal, () => 0), error => error === reason);
  assert.equal(calls, 1);
});

test("a home that is in memory or that nothing shows reaches a disk is refused before a disk write",
  { skip: process.platform !== "linux" && "needs Linux" }, async t => {
    const refused = (path: string, why: string) => (error: unknown) => error instanceof Error &&
      error.message === `FABRIC_HOME must be on a disk filesystem: ${why}`;
    await assert.rejects(hostResources("/proc"), refused("/proc",
      "nothing shows that it would reach a disk: /proc is on a filesystem of type 0x9fa0, which is not a known disk filesystem"));
    if (!memory) return;
    const home = await mkdtemp("/dev/shm/fabric-speed-memory-");
    t.after(() => rm(home, { recursive: true, force: true }));
    await assert.rejects(hostResources(home), refused(home, `${home} is on tmpfs`));
    assert.deepEqual(await readdir(home), []);
  });
