import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseJobOutcome } from "@fabric/contract";
import { checkNative } from "../../packages/cli/src/local.ts";
import { startLoopbackFleet } from "../../packages/cli/src/loopback-fleet.ts";
import { enrolledPool } from "../../packages/cli/src/enrollment.ts";

const signal = AbortSignal.timeout(60_000);
// Every loopback provider shares this host, so each applies the same native-vm rule.
const backend = (await checkNative()).available ? "native-vm" : "wasm";
// A small queue leaves work for the late provider when each fixture runs one guest at a time.
await using fabric = await startLoopbackFleet(signal, ["--max-jobs", "1"]);
await fabric.join("fleet-2");
const pool = await enrolledPool(fabric.home);
await using registry = pool.registry.start(125);
await registry.refresh();
assert.deepEqual(registry.list().map(view => view.state), ["ready", "ready"]);

const jobCount = 8;
const jobs = join(fabric.directory, "jobs.jsonl");
await writeFile(jobs, Array.from({ length: jobCount }, (_, i) => JSON.stringify({
  command: "/bin/sh", args: ["-ec", "sleep 2; sum=$(printf '%s\\n' \"$1\" | sha256sum); printf '%s\\n' \"${sum%% *}\"", "fleet", `job-${i + 1}`],
  cpus: 1 + i % 2, memoryMiB: 256,
})).join("\n") + "\n");
const batch = fabric.run(["batch", jobs, "--deadline", "30s", "--json"]);
async function waitForBothProviders() {
  for await (const _ of registry.watch(AbortSignal.any([signal, AbortSignal.timeout(15_000)]))) {
    if (registry.list().every(view => view.state === "ready" && view.offer.freeSlots === 0)) return;
  }
  throw new Error("The initial providers did not both accept work in time");
}
await Promise.race([waitForBothProviders(), batch.then(() => { throw new Error("Batch completed before late enrollment"); })]);
console.log("Both initial providers are busy. Joining fleet-3 while the batch runs.");
await fabric.join("fleet-3");
const { stdout, stderr } = await batch;
assert.equal(stderr, "");
const rows = stdout.trimEnd().split("\n").map(line => JSON.parse(line));
const summary = rows.pop();
assert.equal(summary.type, "summary");
assert.equal(summary.done, jobCount);
assert.equal(summary.failed, 0);
assert.deepEqual(summary.queued, []);
assert.equal(rows.length, jobCount);
const used = new Set();
for (const [index, row] of rows.entries()) {
  assert.equal(row.index, index);
  const parsed = parseJobOutcome(row.outcome);
  assert.equal(parsed.ok, true, JSON.stringify(parsed.error));
  const outcome = parsed.value;
  assert.equal(outcome.status, "done");
  assert.equal(outcome.exitCode, 0);
  assert.equal(outcome.receipt.backend.kind, backend);
  if (backend === "wasm") assert.equal(outcome.receipt.fallback?.from, "native-vm");
  assert.equal(outcome.receipt.provider.id, row.provider.id);
  const expected = createHash("sha256").update(`job-${index + 1}\n`).digest("hex");
  assert.equal(outcome.stdout, expected + "\n");
  used.add(row.provider.name);
}
assert.deepEqual(used, new Set(["fleet-1", "fleet-2", "fleet-3"]));
process.stdout.write(stdout);
