import assert from "node:assert/strict";
import test from "node:test";
import { residencyAbi } from "../federation/fabric/kernel-info.mjs";
import { needsNumaPlacement, placementCapacity } from "../federation/fabric/policy.mjs";
import { combineOwners, memory64ResidencyLayout, regionPublisher, residencyViews } from "../federation/fabric/region-owners.mjs";

test("wasm32 owner tables accept linker addresses exported as i64 and reject addresses outside the memory", () => {
  const buffer = new SharedArrayBuffer(3 * 65536);
  const exports = { kw_fabric_residency: { value: 65536n }, kw_fabric_epoch: { value: 131072n } };
  for (const abi of ["pair32", "members32"]) {
    const { table, epoch } = residencyViews(buffer, exports, 3, abi);
    assert.equal(table.byteOffset, 65536);
    assert.equal(epoch.byteOffset, 131072);
    assert.throws(() => residencyViews(buffer, { ...exports, kw_fabric_epoch: { value: 2n ** 32n + 8n } }, 3, abi), RangeError);
  }
});

test("memory64 requires its own residency export even when every wasm32 placement export exists", () => {
  const globals = new Set(["kw_fabric_residency", "kw_fabric_epoch"]);
  assert.equal(residencyAbi(globals, false), "pair32");
  for (const key of ["kw_fabric_layout", "kw_fabric_members", "kw_fabric_policy", "kw_fabric_decisions"]) globals.add(key);
  assert.equal(residencyAbi(globals, false), "members32");
  assert.equal(residencyAbi(globals, true), undefined);
  globals.add("kw_fabric_residency_regions");
  assert.equal(residencyAbi(globals, true), undefined);
  globals.add("kw_fabric_residency_table");
  globals.delete("kw_fabric_residency");
  assert.equal(residencyAbi(globals, true), "pair64");
  globals.delete("kw_fabric_epoch");
  assert.equal(residencyAbi(globals, true), undefined);
});

test("publish two-host residency for the last physical region in a sparse 16 GiB memory64", () => {
  const regions = 16 * 1024 * 16;
  const memory = new WebAssembly.Memory({ address: "i64", initial: BigInt(regions), maximum: BigInt(regions), shared: true });
  const low = 65536, high = 2 ** 32 + low;
  const global = address => new WebAssembly.Global({ value: "i64" }, BigInt(address));
  const exports = { kw_fabric_residency_table: global(high + 65536 * 9 + 8), kw_fabric_epoch: global(high + 65536 * 8),
    kw_fabric_residency_regions: global(high + 65536 * 9) };
  const countSlot = new BigUint64Array(memory.buffer, Number(exports.kw_fabric_residency_regions.value), 1);
  const tableSlot = new BigUint64Array(memory.buffer, Number(exports.kw_fabric_residency_table.value), 1);
  Atomics.store(tableSlot, 0, BigInt(high));
  Atomics.store(countSlot, 0, BigInt(regions));
  const { table, epoch } = residencyViews(memory.buffer, exports, regions, "pair64");
  const publisher = regionPublisher(table);
  const votes = new Int8Array(regions);
  votes[0] = -1;
  votes[regions - 1] = 1;
  publisher.publish(combineOwners(votes));
  Atomics.add(epoch, 0, 1);
  assert.equal(table[0], 1);
  assert.equal(table[65536], 0);
  assert.equal(table[regions - 1], 2);
  assert.equal(new Uint16Array(memory.buffer, low, 1)[0], 0);
  assert.equal(epoch[0], 1);
  votes[regions - 1] = -1;
  publisher.publish(combineOwners(votes));
  assert.equal(table[regions - 1], 1);
  assert.equal(publisher.stats().writtenBytes, 524288 + 4096);
  const bad = (field, value) => ({ ...exports, [field]: { value } });
  for (const pointer of [-1n, 0n, BigInt(high + 1), 2n ** 61n, BigInt(memory.buffer.byteLength), high]) {
    assert.throws(() => residencyViews(memory.buffer, bad("kw_fabric_residency_table", pointer), regions, "pair64"), /address or extent/);
  }
  for (const base of [0n, BigInt(high) + 2n, BigInt(memory.buffer.byteLength - 65536), 2n ** 63n]) {
    Atomics.store(tableSlot, 0, base);
    assert.throws(() => residencyViews(memory.buffer, exports, regions, "pair64"), /address or extent/);
  }
  Atomics.store(tableSlot, 0, BigInt(high));
  assert.throws(() => residencyViews(memory.buffer, bad("kw_fabric_epoch", BigInt(high)), regions, "pair64"), /Overlapping/);
  assert.throws(() => residencyViews(memory.buffer, bad("kw_fabric_residency_regions", exports.kw_fabric_residency_table.value), regions, "pair64"), /Overlapping/);
  for (const count of [0n, 65536n, BigInt(regions) + 1n, 2n ** 63n]) {
    Atomics.store(countSlot, 0, count);
    assert.throws(() => residencyViews(memory.buffer, exports, regions, "pair64"), /capacity/);
  }
  assert.throws(() => residencyViews(memory.buffer, exports, regions, "members32"), /Unsupported/);
});

test("size dynamic residency tables beyond 256 GiB without reserving a guest", () => {
  const byteLength = 513 * 2 ** 30;
  const slots = { table: 16n, regions: 24n, epoch: 65536n };
  const capacity = BigInt(byteLength / 65536), base = 512n << 30n;
  const layout = memory64ResidencyLayout(byteLength, slots, capacity, base);
  assert.equal(layout.count, 8404992);
  assert.equal(layout.base + (layout.count - 1) * 2, Number(base + (capacity - 1n) * 2n));
  assert.throws(() => memory64ResidencyLayout(byteLength, slots, capacity, BigInt(byteLength) - 65536n), /extent/);
});

test("admit large fixed-residency guests only for a matching two-host kernel", () => {
  const kernel = { cpuLimit: 40, maxResidencyMembers: 2, memory64Residency: true };
  assert.equal(placementCapacity(kernel, 16384, "residency"), 2);
  assert.equal(placementCapacity({ ...kernel, memory64Residency: false }, 8192, "residency"), 0);
  assert.equal(placementCapacity(kernel, 513 * 1024, "residency"), 2);
  for (const mode of ["learned", "numa"]) {
    assert.equal(placementCapacity({ ...kernel, learnedPlacement: true }, 8192, mode), 0);
    assert.throws(() => needsNumaPlacement({ placement: mode }, { hosts: 2, memoryMiB: 8192 }), /two hosts/);
  }
  assert.equal(needsNumaPlacement({ placement: "residency" }, { hosts: 2, memoryMiB: 16384 }), true);
  assert.throws(() => needsNumaPlacement({ placement: "residency" }, { hosts: 3, memoryMiB: 8192 }), /two hosts/);
});

test("banked residency publishes the full logical guest through upper-bank metadata", () => {
  const page = 65536, bankPages = [262144, 32], regions = bankPages[0] + bankPages[1];
  const buffers = bankPages.map(n => new WebAssembly.Memory({
    address: "i64", initial: BigInt(n), maximum: BigInt(n), shared: true,
  }).buffer);
  const boundary = buffers[0].byteLength;
  const exports = {
    kw_fabric_residency_table: { value: BigInt(boundary + 20 * page + 8) },
    kw_fabric_residency_regions: { value: BigInt(boundary + 20 * page) },
    kw_fabric_epoch: { value: BigInt(boundary + 21 * page) },
  };
  const pointer = new BigUint64Array(buffers[1], 20 * page + 8, 1);
  const count = new BigUint64Array(buffers[1], 20 * page, 1);
  Atomics.store(count, 0, BigInt(regions));
  const owners = new Uint16Array(regions);
  owners[0] = owners[page / 2 - 1] = 1;
  owners[page / 2] = owners[regions - 1] = 2;

  // First point to a table whose first page is in bank zero; then one
  // entirely in the upper bank, leaving the control fields undisturbed.
  for (const base of [boundary - page, boundary + 10 * page]) {
    Atomics.store(pointer, 0, BigInt(base));
    const { table, epoch } = residencyViews(buffers, exports, regions, "pair64");
    const publisher = regionPublisher(table);
    publisher.publish(owners);
    publisher.publish(owners);
    const at = i => {
      const addr = base + i * 2, bank = addr >= boundary ? 1 : 0;
      return new Uint16Array(buffers[bank], addr - bank * boundary, 1)[0];
    };
    for (const index of [0, page / 2 - 1, page / 2, 262144, regions - 1]) assert.equal(at(index), owners[index]);
    owners[regions - 1] = 3;
    publisher.publish(owners);
    assert.equal(at(regions - 1), 3);
    assert.equal(publisher.stats().writtenBytes, owners.byteLength + 64);
    Atomics.store(epoch, 0, 42);
    assert.equal(Atomics.load(new Uint32Array(buffers[1], 21 * page, 1), 0), 42);
    owners[regions - 1] = 2;
  }
  assert.throws(() => residencyViews(buffers, exports, bankPages[0], "pair64"), /region count/);
  Atomics.store(count, 0, BigInt(bankPages[0]));
  assert.throws(() => residencyViews(buffers, exports, regions, "pair64"), /capacity/);
});
