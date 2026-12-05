// struct kw_fabric_spill_cost, which a kernel that weighs what spreading costs
// exports. The primary writes how long each member's CPUs have waited for
// memory from another member; the kernel sets that against the CPU time the
// other members added (kw_spill_check in kernel/sched/core.c). A value that
// has not changed is not written, so an idle guest's members keep their
// copies of the page. Returns undefined for a kernel without it.
export function spillCost(memory, exports) {
  if (!exports.kw_fabric_spill_cost) return;
  const address = Number(exports.kw_fabric_spill_cost.value);
  const [version, members] = new Uint32Array(memory.buffer, address, 2);
  if (version !== 1 || address % 65536) throw new Error("Unsupported fabric spill-cost layout");
  const waits = new BigUint64Array(memory.buffer, address + 8, members);
  return {
    wait(member, waitNs) {
      const value = BigInt(Math.round(waitNs));
      if (member < members && Atomics.load(waits, member) !== value) Atomics.store(waits, member, value);
    },
  };
}
