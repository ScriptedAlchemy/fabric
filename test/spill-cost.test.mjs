import assert from "node:assert/strict";
import test from "node:test";
import { spillCost } from "../lab/federation/fabric/placement.mjs";

test("spillCost writes each member's wait into a kernel that exports the table", () => {
  const memory = new WebAssembly.Memory({ initial: 3, maximum: 3, shared: true });
  assert.equal(spillCost(memory, {}), undefined);
  const header = new Uint32Array(memory.buffer, 65536, 2), waits = new BigUint64Array(memory.buffer, 65536 + 8, 4);
  assert.throws(() => spillCost(memory, { kw_fabric_spill_cost: { value: 65536 } }), /spill-cost layout/);
  header.set([1, 2]);
  assert.throws(() => spillCost(memory, { kw_fabric_spill_cost: { value: 65544 } }), /spill-cost layout/);
  // A memory64 kernel exports the address as a BigInt.
  const spill = spillCost(memory, { kw_fabric_spill_cost: { value: 65536n } });
  spill.wait(0, 1500.4);
  spill.wait(1, 7);
  spill.wait(2, 9);
  assert.deepEqual([...waits], [1500n, 7n, 0n, 0n]);
});
