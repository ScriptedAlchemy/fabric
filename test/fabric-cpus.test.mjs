import assert from "node:assert/strict";
import test from "node:test";
import { checkCpuRequest, negotiateCpus } from "../lab/federation/fabric/cpus.mjs";

test("an unspecified guest uses all offered cores including unequal hosts", () => {
  for (const [local, remote] of [[20, 20], [4, 20], [20, 4]]) {
    assert.deepEqual(negotiateCpus(undefined, undefined, local, remote), { cpus: local + remote, primaryCpus: local });
  }
  assert.deepEqual(negotiateCpus(undefined, 3, 20, 7), { cpus: 10, primaryCpus: 3 });
});

test("explicit guest CPU requests fit the offered cores or fail", () => {
  assert.deepEqual(negotiateCpus(12, undefined, 2, 20), { cpus: 12, primaryCpus: 2 });
  assert.deepEqual(negotiateCpus(12, undefined, 20, 2), { cpus: 12, primaryCpus: 10 });
  assert.throws(() => negotiateCpus(41, undefined, 20, 20), /lacks the requested/);
  assert.throws(() => negotiateCpus(40, 21, 20, 20), /Primary host lacks/);
  assert.throws(() => checkCpuRequest(1, undefined, 256), /at least one vCPU/);
  assert.throws(() => checkCpuRequest(2, 2, 256), /at least one vCPU/);
});
