import { readFile } from "node:fs/promises";
import { availableParallelism, totalmem } from "node:os";
import { FabricUnavailableError } from "./errors.mjs";
import { discoverLinks } from "./links.mjs";
import { hardwareModel } from "./hardware-model.mjs";
import { hostKey, loadAddon, resolveNative } from "./native.mjs";

const yes = detail => ({ available: true, ...detail });
const no = reason => ({ available: false, reason });

// The engine rejects an oversized memory at compile time, so a declaration
// measures the addressing limit without reserving any memory.
export function sharedMemory64LimitMiB(ceilingMiB = 1 << 24) {
  function accepts(mib) {
    const pages = mib * 16;
    const maximum = [];
    let rest = pages;
    do {
      const next = Math.floor(rest / 128);
      maximum.push((rest % 128) | (next ? 0x80 : 0));
      rest = next;
    } while (rest);
    const entry = [1, 3, 101, 110, 118, 6, 109, 101, 109, 111, 114, 121, 2, 7, 1, ...maximum];
    try {
      new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0, 2, entry.length, ...entry));
      return true;
    } catch (error) {
      if (error instanceof WebAssembly.CompileError) return false;
      throw error;
    }
  }
  if (!accepts(1)) return 0;
  let low = 1, high = ceilingMiB;
  if (accepts(high)) return high;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (accepts(middle)) low = middle; else high = middle;
  }
  return low;
}

// `direct` reports whether this host's pager can carry pages over verbs
// itself; without it, paging uses the rdma-link bridge.
export async function rdma(transport = {}, base) {
  if (transport.rdma === false) return no("RDMA disabled by this host");
  if (process.platform !== "linux") return no("RDMA verbs need Linux");
  let { device, port, gidIndex } = transport;
  if (device === undefined || port === undefined || gidIndex === undefined) {
    const link = (await discoverLinks({ transport })).find(candidate => candidate.kind === "rdma");
    if (!link) return no("No active RoCE v2 link with an IPv4 address");
    ({ device, port, gidIndex } = link);
  }
  const root = `/sys/class/infiniband/${device}/ports/${port}`;
  const state = await readFile(`${root}/state`, "utf8").catch(() => null);
  if (state === null) return no(`No RDMA device ${device} port ${port}`);
  if (!/\bACTIVE\b/.test(state)) return no(`${device} port ${port} is ${state.trim()}`);
  const gid = (await readFile(`${root}/gids/${gidIndex}`, "utf8").catch(() => "")).trim();
  if (!gid || /^[0:]+$/.test(gid)) return no(`${device} port ${port} has no GID ${gidIndex}`);
  const link = await resolveNative("rdma-link", { base });
  if (!link.path) return no(link.reason);
  const pager = await loadAddon("pager", { base });
  return yes({ device, port, gidIndex, gid, bridge: link.path, direct: typeof pager.exports?.openWire === "function" });
}

// Throw for the first required capability this host lacks.
export function requireCapabilities(capabilities, names) {
  for (const name of names) {
    if (!capabilities[name]?.available) throw new FabricUnavailableError(name, capabilities[name]?.reason ?? "unavailable");
  }
}

/**
 * Probe what this host can contribute to a fabric. Every feature is gated on
 * the result: a guest across hosts needs coherent page faults, an RDMA transport needs
 * an active verbs port and the bridge, and compression needs LZ4 on both ends.
 */
export async function probeCapabilities({ rdma: rdmaPort, base } = {}) {
  const pager = ["linux", "darwin"].includes(process.platform) ? await loadAddon("pager", { base }) : { reason: "no native coherence backend for this host" };
  const native = pager.exports?.probe?.();
  const metal = process.platform === "darwin" ? await resolveNative("metal-codec", { base }) : { reason: "Metal needs macOS" };
  return {
    host: hostKey(), hardwareModel: await hardwareModel(),
    cores: availableParallelism(),
    memoryMiB: Math.floor(totalmem() / 1048576),
    sharedArrayBuffer: typeof SharedArrayBuffer === "function",
    sharedMemory64LimitMiB: sharedMemory64LimitMiB(),
    pageSize: native?.pageSize,
    pager: pager.path ? yes({ path: pager.path }) : no(pager.reason),
    coherentPaging: native?.darwinFaults ? yes({ backend: "mach-vm" }) : native?.userfaultfd ? yes({ backend: "userfaultfd" }) : no(native?.userfaultfdReason ?? pager.reason ?? "pager unavailable"),
    userfaultfd: !native ? no(pager.reason ?? "pager addon missing")
      : native.userfaultfd ? yes({ threadIds: native.threadIds }) : no(native.userfaultfdReason),
    lz4: !native ? no(pager.reason ?? "pager addon missing") : native.lz4 ? yes() : no(native.lz4Reason),
    // GPU codecs were slower than CPU LZ4 per 64 KiB fault, so paging never selects them.
    cuda: native?.cudaDriver ? yes({ paging: false }) : no(native ? "libcuda.so.1 not found" : "needs the Linux pager probe"),
    metal: metal.path ? yes({ path: metal.path, paging: "lent regions" }) : no(metal.reason),
    rdma: await rdma(rdmaPort, base),
    // Reported for planning; negotiation offers RDMA, TLS or authenticated TCP.
    quic: process.getBuiltinModule?.("node:quic") ? yes({ transport: false }) : no("this Node build has no node:quic"),
  };
}
