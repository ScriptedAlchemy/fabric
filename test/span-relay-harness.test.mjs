import assert from "node:assert/strict";
import test from "node:test";
import { verifySample } from "../scripts/measure-span/relay/measure.mjs";

const digest = "ab".repeat(32);
const expected = { hashes: [digest, digest], origin: "origin", peer: "peer", producers: 2 };
const root = { provider: { name: "origin" }, argv0: "/bin/sh", exit: { status: 0 } };
const producer = { provider: { name: "peer" }, argv0: "/work/producer.sh", exit: { status: 0 } };
const result = { exitCode: 0, signal: null, stdout: `1 ${digest}\n2 ${digest}\n`, stderr: "",
  truncated: { stdout: false, stderr: false }, processes: [root, producer, producer] };

test("a relay sample requires every expected digest and successful producer placement", () => {
  assert.deepEqual(verifySample(result, expected), [digest, digest]);
  for (const stdout of [`1 ${digest}\n1 ${digest}\n`, `1 ${digest}\n2 ${"cd".repeat(32)}\n`, `1 ${digest}\n`]) {
    assert.throws(() => verifySample({ ...result, stdout }, expected), /digests/);
  }
  for (const misplaced of [{ ...producer, provider: root.provider }, { ...producer, exit: { signal: 9 } }]) {
    assert.throws(() => verifySample({ ...result, processes: [root, producer, misplaced] }, expected), /placed producers/);
  }
  assert.throws(() => verifySample({ ...result, exitCode: 1 }, expected), /command/);
});
