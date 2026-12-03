const onlineCommand = 'for cpu do grep -q "^cpu${cpu} " /proc/stat || echo "$cpu" > /proc/kw_cpu_online || exit 1; done; cat /sys/devices/system/cpu/online';

function online(list, cpu) {
  return list.trim().split(",").some(range => {
    const [first, last = first] = range.split("-").map(Number);
    return first <= cpu && cpu <= last;
  });
}

export function reservedCpuSlots({ vm, peer, reserved, active, primaryCpus, workersRunning, bindMember, bootTimeoutMs }) {
  const leaves = new Map();
  const busy = new Set();
  async function bringOnline(leaf) {
    const [first, last] = leaf.cpus;
    const ids = Array.from({ length: last - first + 1 }, (_, i) => first + i);
    const result = await vm.exec("sh", ["-ec", onlineCommand, "cpu-online", ...ids.map(String)], { user: "root", timeout: Math.max(bootTimeoutMs, ids.length * 35000) });
    if (result.exitCode !== 0 || !ids.every(cpu => online(result.stdout, cpu)) || !await workersRunning(ids)) {
      throw new Error(`Guest did not bring reserved CPUs ${first}–${last} online: ${result.stderr || result.stdout}`);
    }
    return { ...leaf, online: result.stdout.trim() };
  }
  function record(leaf) {
    if (leaves.has(leaf.slot)) return;
    leaves.set(leaf.slot, leaf);
    active.push({ slot: leaf.slot, host: leaf.identity, first: leaf.cpus[0], count: leaf.cpus[1] - leaf.cpus[0] + 1,
      member: leaf.member, link: leaf.link, paging: leaf.paging });
    active.sort((a, b) => a.first - b.first);
  }
  return {
    async addLeaf(options) {
      const { slot, signal } = options;
      const spec = reserved.find(r => r.slot === slot);
      if (!spec || leaves.has(slot) || busy.has(slot)) throw new Error("Fabric CPU slot is unknown or already claimed");
      busy.add(slot);
      try {
        const leaf = await peer.addLeaf(options);
        try {
          signal?.throwIfAborted();
          if (leaf.cpus[0] !== primaryCpus + spec.first || leaf.cpus[1] !== primaryCpus + spec.first + spec.count - 1) throw new Error("Fabric member CPU range changed during admission");
          bindMember?.(leaf.member, leaf.identity, slot);
          const result = await bringOnline(leaf);
          record(leaf);
          return result;
        } catch (cause) {
          try { await peer.abortLeaf(slot); }
          catch {
            record(leaf);
            throw Object.assign(new Error(`CPU slot ${slot} has started and retains its provider: ${cause.message}`, { cause }), { memberActive: true, member: leaf });
          }
          bindMember?.(leaf.member, undefined, slot);
          throw cause;
        }
      } finally { busy.delete(slot); }
    },
    async onlineLeaf(slot) {
      const leaf = leaves.get(slot);
      if (!leaf || busy.has(slot)) throw new Error("Fabric CPU slot is unavailable");
      busy.add(slot);
      try { return await bringOnline(leaf); }
      finally { busy.delete(slot); }
    },
  };
}
