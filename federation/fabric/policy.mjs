export const defaultPolicy = Object.freeze({
  predictor: "window", window: 2, ownership: "off", compression: "off", measure: true,
});

export function normalizePolicy(policy = {}) {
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
  if (typeof p.measure !== "boolean") throw new TypeError("measure must be a boolean");
  return Object.freeze(p);
}

export function requiredCapabilities(policy) {
  return ["userfaultfd", ...(policy.compression === "lz4" ? ["lz4"] : [])];
}

// Positional arguments of native/pager.cc attach() after (memory, fd, primary).
export function pagerArguments(policy, modelSeed) {
  const p = normalizePolicy(policy);
  // The fourth and sixth slots after primary are reserved by the native ABI.
  const args = [p.predictor === "window", p.measure, p.compression === "lz4", false, p.window, false];
  if (p.ownership === "logistic") return [...args, true, modelSeed ?? null, "logistic"];
  if (modelSeed != null) throw new Error("Restoring weights requires logistic ownership");
  return args;
}

export function pagerAttach(addon, policy) {
  if (typeof addon?.attach !== "function") throw new TypeError("Expected the native pager addon");
  return (memory, fd, primary, modelSeed) => addon.attach(memory, fd, primary, ...pagerArguments(policy, modelSeed));
}
