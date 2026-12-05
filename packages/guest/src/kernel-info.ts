// What a kernel bundle and a booted guest report about their CPUs and memory.

const stockSmpCpus = 16;
export const legacyPolicyStride = 8;

function customSection(bytes: Uint8Array | ArrayBuffer, wanted: string) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (view.length < 8 || view[0] !== 0 || view[1] !== 0x61 || view[2] !== 0x73 || view[3] !== 0x6d) return undefined;
  let offset = 8;
  const leb = () => {
    let value = 0, shift = 0, byte;
    do { byte = view[offset++] ?? 0; value += (byte & 0x7f) * 2 ** shift; shift += 7; } while (byte & 0x80 && offset < view.length);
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
export function kernelCpuLimit(kernel: unknown) {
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

// A named custom section of a kernel given as bytes or a compiled module.
function sectionOf(kernel: unknown, name: string) {
  if (kernel instanceof WebAssembly.Module) {
    const [found] = WebAssembly.Module.customSections(kernel, name);
    return found && new Uint8Array(found);
  }
  if (kernel instanceof Uint8Array || kernel instanceof ArrayBuffer) return customSection(kernel, name);
  return undefined;
}

/**
 * Whether a kernel bundle carries the late CPU bring-up trigger
 * (/proc/kw_cpu_online). Version 2 also handles a cold CPU entering through
 * the resume entry of a restored SDK worker.
 * Only a `--cpu-online` build writes it. This says the kernel can bring a
 * reserved CPU online, not that a given guest booted with any in reserve.
 */
export function kernelSupportsCpuOnline(kernel: unknown, { afterRestore = false } = {}) {
  const section = sectionOf(kernel, "unkernel.cpu-online");
  if (!section) return false;
  if (section.byteLength !== 4) throw new Error("Invalid CPU online marker in kernel bundle");
  const version = new DataView(section.buffer, section.byteOffset, 4).getUint32(0, true);
  return version === 2 || (!afterRestore && version === 1);
}

/** The kernel command line bundled with a kernel (its `unkernel.cmdline` section), if any. */
export function bundledCmdline(kernel: unknown) {
  const section = sectionOf(kernel, "unkernel.cmdline");
  return section && new TextDecoder().decode(section);
}

/** Usable memory geometry recorded when the fabric NUMA kernel was bundled. */
export function fabricMemoryShape(kernel: unknown) {
  const name = "unkernel.fabric-memory";
  const section = kernel instanceof WebAssembly.Module ? WebAssembly.Module.customSections(kernel, name)[0] :
    kernel instanceof Uint8Array || kernel instanceof ArrayBuffer ? customSection(kernel, name) : undefined;
  if (!section) return undefined;
  const bytes = new Uint8Array(section);
  if (bytes.length !== 20) throw new Error("Invalid fabric memory shape");
  const words = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = words.getUint32(0, true), sectionBytes = words.getUint32(4, true);
  const lowReservedBytes = words.getUint32(8, true), initrdReservedBytes = words.getUint32(12, true);
  const secondaryCpuBytes = words.getUint32(16, true);
  if (version !== 1 || sectionBytes !== 16 * 1048576 || !lowReservedBytes || !secondaryCpuBytes)
    throw new Error("Unsupported fabric memory shape");
  return { sectionBytes, lowReservedBytes, initrdReservedBytes, secondaryCpuBytes };
}

export function minimumFabricMemoryMiB(shape: NonNullable<ReturnType<typeof fabricMemoryShape>>, grants: readonly number[]) {
  const { sectionBytes, lowReservedBytes, initrdReservedBytes, secondaryCpuBytes } = shape;
  if (![sectionBytes, lowReservedBytes, secondaryCpuBytes].every(n => Number.isSafeInteger(n) && n > 0) ||
      !Number.isSafeInteger(initrdReservedBytes) || initrdReservedBytes < 0 ||
      !grants.length || !grants.every(n => Number.isSafeInteger(n) && n > 0))
    throw new RangeError("Invalid fabric memory reservations or CPU grants");
  let sections = Math.ceil(lowReservedBytes / sectionBytes);
  grants.forEach((n, member) => {
    const cpus = n - (member === 0 ? 1 : 0);
    sections += Math.ceil((cpus * secondaryCpuBytes + 1) / sectionBytes);
  });
  return Math.ceil((sections * sectionBytes + initrdReservedBytes) / 1048576);
}

/** Count the CPUs in a Linux CPU list such as "0-19" or "0,2-3". */
export function countCpuList(list: string) {
  return String(list).trim().split(",").filter(Boolean).reduce((count, part) => {
    const [first = NaN, last = first] = part.split("-").map(Number);
    return count + last - first + 1;
  }, 0);
}

export const guestProbe: [string, string[]] = ["sh", ["-c", `IFS= read -r online </sys/devices/system/cpu/online
while IFS= read -r memory; do case "$memory" in MemTotal:*) break;; esac; done </proc/meminfo
IFS= read -r present </sys/devices/system/cpu/present
printf '%s\\n' "$online" "$memory" "$present"`]];

/**
 * Parse guestProbe's output. Present CPUs beyond the online ones are reserved:
 * declared at boot, offline, and able to come online later (cpu-online.mjs).
 */
export function parseGuestProbe(stdout: string) {
  const [online = "", memory = "", present = ""] = stdout.trim().split("\n");
  const kib = Number(/MemTotal:\s+(\d+)/.exec(memory)?.[1]);
  const onlineCpus = countCpuList(online), presentCpus = countCpuList(present);
  return { online: online.trim(), onlineCpus, linuxMemTotalMiB: Number.isFinite(kib) ? Math.round(kib / 1024) : undefined,
    ...(presentCpus && { present: present.trim(), presentCpus, reservedCpus: presentCpus - onlineCpus }) };
}

export function residencyAbi(globals: ReadonlySet<string>, memory64: boolean) {
  if (!globals.has("kw_fabric_epoch")) return undefined;
  if (memory64) return globals.has("kw_fabric_residency_table") && globals.has("kw_fabric_residency_regions") ? "pair64" : undefined;
  if (!globals.has("kw_fabric_residency")) return undefined;
  return globals.has("kw_fabric_members") ? "members32" : "pair32";
}
