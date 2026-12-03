// What a kernel bundle and a booted guest report about their CPUs and memory.

const stockSmpCpus = 16;

function customSection(bytes, wanted) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (view.length < 8 || view[0] !== 0 || view[1] !== 0x61 || view[2] !== 0x73 || view[3] !== 0x6d) return undefined;
  let offset = 8;
  const leb = () => {
    let value = 0, shift = 0, byte;
    do { byte = view[offset++]; value += (byte & 0x7f) * 2 ** shift; shift += 7; } while (byte & 0x80 && offset < view.length);
    return value;
  };
  while (offset < view.length) {
    const id = view[offset++];
    const size = leb();
    const end = offset + size;
    if (id === 0) {
      const length = leb();
      const name = new TextDecoder().decode(view.subarray(offset, offset + length));
      if (name === wanted) return view.subarray(offset + length, end);
    }
    offset = end;
  }
  return undefined;
}

/**
 * The most CPUs a kernel bundle brings up: its `unkernel.smp-cpus` section,
 * else the stock SMP configuration's 16. Undefined when the kernel is not
 * available as bytes or a compiled module.
 */
export function kernelCpuLimit(kernel) {
  let section;
  if (kernel instanceof WebAssembly.Module) {
    const [found] = WebAssembly.Module.customSections(kernel, "unkernel.smp-cpus");
    section = found && new Uint8Array(found);
  } else if (kernel instanceof Uint8Array || kernel instanceof ArrayBuffer) {
    section = customSection(kernel, "unkernel.smp-cpus");
  } else return undefined;
  if (!section) return stockSmpCpus;
  if (section.byteLength !== 4) throw new Error("Invalid SMP CPU limit in kernel bundle");
  return new DataView(section.buffer, section.byteOffset, 4).getUint32(0, true);
}

/** Count the CPUs in a Linux CPU list such as "0-19" or "0,2-3". */
export function countCpuList(list) {
  return String(list).trim().split(",").filter(Boolean).reduce((count, part) => {
    const [first, last = first] = part.split("-").map(Number);
    return count + last - first + 1;
  }, 0);
}

export const guestProbe = ["sh", ["-c", "cat /sys/devices/system/cpu/online; grep MemTotal /proc/meminfo"]];

/** Parse guestProbe's output. */
export function parseGuestProbe(stdout) {
  const [online = "", memory = ""] = stdout.trim().split("\n");
  const kib = Number(/MemTotal:\s+(\d+)/.exec(memory)?.[1]);
  return { online: online.trim(), onlineCpus: countCpuList(online), linuxMemTotalMiB: Number.isFinite(kib) ? Math.round(kib / 1024) : undefined };
}

export function hasPlacementGlobals(globals) {
  return ["kw_fabric_residency", "kw_fabric_epoch", "kw_fabric_members", "kw_fabric_decisions", "kw_fabric_policy"]
    .every(name => globals.has(name));
}
