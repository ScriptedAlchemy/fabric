//   pollUs: microseconds the pager polls its transport after activity before
//     it sleeps (0..5000). Omitted, the transport chooses: 200 on direct RDMA,
//     50 on sockets.
//   holdUs: microseconds a host keeps a page it just won exclusively before
//     giving it up again (0..5000). Default 0: surrender on request.
//   hold: "fixed" (default) applies holdUs to every such page. "adaptive"
//     treats holdUs as a ceiling: a page earns a longer hold each time it
//     bounces straight back, and loses it when it stays away.
export const defaultPolicy = Object.freeze({
  predictor: "window", window: 2, ownership: "off", compression: "off", measure: true,
});

// The measured settings for a direct RDMA pair, applied only once that path is
// negotiated: "hold" or "residency", and with "-raw" pages uncompressed, which
// the link carries faster than either host can compress them.
export function directDefaults(defaults) {
  if (typeof defaults !== "string") return undefined;
  const raw = defaults.endsWith("-raw"), mode = raw ? defaults.slice(0, -4) : defaults;
  return mode === "hold" || mode === "residency" ? { mode, raw } : undefined;
}

export function negotiatedPagePolicy(policy, defaults, peer) {
  const chosen = directDefaults(defaults);
  if (!chosen || peer.kind !== "rdma" || peer.pagingPath !== "direct") return policy;
  return { ...policy, holdUs: 200, ...(chosen.mode === "residency" && { placement: "residency" }),
    ...(chosen.raw && { compression: "off" }) };
}

const maxPlacementMembers = 256, sectionMiB = 16;

export function placementCapability(mode) {
  return mode === "shadow" ? "shadowPlacement" : mode === "residency" ? "residencyPlacement" : "learnedPlacement";
}

export function placementCapacity(kernel, memoryMiB = 4096, mode) {
  if (mode === "shadow" && kernel?.shadowPlacement !== true) return 0;
  let width = kernel?.maxResidencyMembers;
  if (mode !== "residency") {
    if (kernel?.learnedPlacement !== true) return 0;
    width = kernel.maxPlacementMembers ?? 8;
  }
  if (!Number.isSafeInteger(width) || width < 2 || !Number.isSafeInteger(kernel.cpuLimit) ||
      !Number.isSafeInteger(memoryMiB) || memoryMiB < 1) return 0;
  if (memoryMiB > 4096) {
    if (mode !== "residency" || kernel.memory64Residency !== true) return 0;
    return Math.min(2, width, kernel.cpuLimit);
  }
  return Math.min(width, kernel.cpuLimit, maxPlacementMembers, Math.floor(memoryMiB / sectionMiB));
}

export function needsNumaPlacement(policy, { hosts, cpus, memoryMiB } = {}) {
  if (policy?.placement === undefined) return false;
  if (!["numa", "residency", "learned", "shadow"].includes(policy.placement)) throw new RangeError('placement must be "numa", "residency", "learned", "shadow" or omitted');
  if ((hosts !== undefined && hosts !== "auto" && (hosts < 2 || hosts > maxPlacementMembers)) || cpus === 1) {
    throw new RangeError(`Fabric NUMA placement needs 2 to ${maxPlacementMembers} fabric members, each with a vCPU`);
  }
  if ((policy.placement === "learned" || policy.placement === "shadow") && policy.measure === false) throw new RangeError("Learned wake-up placement requires page wait measurements");
  if (memoryMiB > 4096 && (policy.placement !== "residency" || (Number.isInteger(hosts) && hosts !== 2)))
    throw new RangeError("Above 4096 MiB, placement requires two hosts and a memory64 fixed-residency kernel");
  if (Number.isInteger(hosts) && memoryMiB !== undefined && hosts > Math.floor(memoryMiB / sectionMiB)) {
    throw new RangeError(`Fabric NUMA placement needs at least ${sectionMiB} MiB per NUMA member`);
  }
  return true;
}

export function normalizePolicy(policy = {}) {
  needsNumaPlacement(policy);
  const p = { ...defaultPolicy, ...policy };
  if (p.predictor === "first-order" || p.predictor === "contextual")
    throw new RangeError(`Page predictor "${p.predictor}" was retired. Use "window" for sequential read-ahead or "off" for demand paging.`);
  if (p.predictor !== "off" && p.predictor !== "window") throw new RangeError(`Unknown page predictor ${p.predictor}`);
  if (!Number.isInteger(p.window) || p.window < 2 || p.window > 32) throw new RangeError("Read-ahead window must be 2..32 pages");
  if (p.predictor !== "window" && p.window !== 2) throw new RangeError("Only the window predictor takes a window size");
  if (p.ownership === "heuristic")
    throw new RangeError('Ownership policy "heuristic" was retired. Use "logistic" to learn from writes or "off" for demand-only ownership.');
  if (p.ownership !== "off" && p.ownership !== "logistic") throw new RangeError(`Unknown ownership policy ${p.ownership}`);
  if (!["off", "lz4"].includes(p.compression)) throw new RangeError(`Unknown page codec ${p.compression}`);
  if (p.speculativeOwnership !== undefined && typeof p.speculativeOwnership !== "boolean") throw new TypeError("speculativeOwnership must be a boolean");
  if (p.latencyAware !== undefined && typeof p.latencyAware !== "boolean") throw new TypeError("latencyAware must be a boolean");
  if (p.latencyAware && p.ownership !== "logistic") throw new RangeError("Latency-aware ownership requires online learning");
  if (p.measurePhases !== undefined && typeof p.measurePhases !== "boolean") throw new TypeError("measurePhases must be a boolean");
  if (typeof p.measure !== "boolean") throw new TypeError("measure must be a boolean");
  if (p.hold !== undefined && p.hold !== "fixed" && p.hold !== "adaptive") throw new RangeError('hold must be "fixed" or "adaptive"');
  if (p.hold === "adaptive" && !p.holdUs) throw new RangeError("An adaptive hold needs holdUs as its ceiling");
  if (p.holdUs !== undefined && (!Number.isInteger(p.holdUs) || p.holdUs < 0 || p.holdUs > 5000)) {
    throw new RangeError("holdUs must be 0..5000 microseconds");
  }
  if (p.pollUs !== undefined && (!Number.isInteger(p.pollUs) || p.pollUs < 0 || p.pollUs > 5000)) {
    throw new RangeError("pollUs must be 0..5000 microseconds");
  }
  return Object.freeze(p);
}

export function requiredCapabilities(policy, capabilities) {
  return [capabilities?.coherentPaging ? "coherentPaging" : "userfaultfd", ...(policy.compression === "lz4" ? ["lz4"] : [])];
}

// Positional arguments of native/pager.cc attach() after (memory, fd, primary).
export function pagerArguments(policy, modelSeed) {
  const p = normalizePolicy(policy);
  // The fourth and sixth slots after primary are reserved by the native ABI.
  const args = [p.predictor === "window", p.measure, p.compression === "lz4", false, p.window, false];
  if (modelSeed != null && p.ownership !== "logistic") throw new Error("Restoring weights requires logistic ownership");
  const mode = p.speculativeOwnership === false ? "observe" : "logistic";
  const ownership = p.ownership === "logistic" ? [true, modelSeed ?? null, mode] : [false, null, "off"];
  // The poll budget is the last slot, so setting it fills the ownership slots.
  if (p.latencyAware) return [...args, ...ownership, p.pollUs ?? null, p.holdUs ?? 0, p.hold === "adaptive", true];
  if (p.holdUs) return [...args, ...ownership, p.pollUs ?? null, p.holdUs, ...(p.hold === "adaptive" ? [true] : [])];
  if (p.pollUs !== undefined) return [...args, ...ownership, p.pollUs];
  return p.ownership === "logistic" ? [...args, ...ownership] : args;
}

export function pagerAttach(addon, policy) {
  if (typeof addon?.attach !== "function") throw new TypeError("Expected the native pager addon");
  return (memory, fd, primary, modelSeed) => addon.attach(memory, fd, primary, ...pagerArguments(policy, modelSeed));
}
