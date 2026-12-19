import "./private-home.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { validateRecord } from "../packages/bench/src/record.ts";

const script = fileURLToPath(new URL("../demos/fabric/checkpoint-motion.mjs", import.meta.url));
const mover = fileURLToPath(new URL("./fixtures/checkpoint-motion-loopback.mjs", import.meta.url));
const kernel = new URL("../build/unkernel.wasm", import.meta.url);

test("checkpoint motion restores through the loopback mover and records one machine in two roles", {
  skip: !existsSync(kernel) && "build/unkernel.wasm is not built",
  timeout: 120_000,
}, async () => {
  const { stdout } = await promisify(execFile)(process.execPath, [script], {
    env: { ...process.env, MOTION_MOVER: mover, MOTION_SMOKE: "1" },
    timeout: 110_000,
  });
  const record = JSON.parse(stdout);
  assert.deepEqual(validateRecord(record), []);
  assert.equal(record.mode, "checkpoint-motion");
  assert.equal(record.network, "none");
  assert.deepEqual(record.providers.map(({ name }) => name), ["source", "destination"]);
  assert.deepEqual(record.providers[0].identity, record.providers[1].identity);
  assert.ok(validateRecord({ ...record, network: "hardware" }).includes("network does not match the provider identities"));
  const [source, destination] = record.providers;
  const differentHost = { ...destination, identity: { ...destination.identity, id: "another-host" } };
  assert.deepEqual(validateRecord({ ...record, network: "hardware", providers: [source, differentHost] }), []);
  assert.equal(record.reference.length, 1);
  assert.equal(record.runs.length, 1);
  const [reference] = record.reference;
  const [{ motion, phases }] = record.runs;
  assert.match(reference.digest, /^[0-9a-f]{64}$/);
  assert.equal(motion.digest, reference.digest);
  assert.equal(motion.restoredMemTotalKiB, motion.memTotalKiB);
  assert.equal(phases[0].jobs[0].provider, "destination");
  assert.ok(motion.copyMs > 0);
  assert.equal(motion.transferMs, motion.writeMs + motion.readMs + motion.copyMs);
});
