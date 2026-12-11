import assert from "node:assert/strict";
import test from "node:test";
import { measureDiskWrite } from "../src/speed-host.ts";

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
