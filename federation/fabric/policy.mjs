// Page policy for one fabric guest. Both hosts must run the same policy so
// paired trials can hold everything else fixed.
//   predictor: "off" | "window" | "first-order" | "contextual"
//   window: 2..32 pages of forward read-ahead for "window"
//   ownership: "off" | "heuristic" | "logistic"
//   compression: "off" | "lz4"
//   measure: per-page fault counters for receipts
export const defaultPolicy = Object.freeze({
  predictor: "window", window: 2, ownership: "off", compression: "off", measure: true,
});

export function normalizePolicy(policy = {}) {
  const p = { ...defaultPolicy, ...policy };
  if (!["off", "window", "first-order", "contextual"].includes(p.predictor)) throw new RangeError(`Unknown page predictor ${p.predictor}`);
  if (!Number.isInteger(p.window) || p.window < 2 || p.window > 32) throw new RangeError("Read-ahead window must be 2..32 pages");
  if (p.predictor !== "window" && p.window !== 2) throw new RangeError("Only the window predictor takes a window size");
  if (!["off", "heuristic", "logistic"].includes(p.ownership)) throw new RangeError(`Unknown ownership policy ${p.ownership}`);
  if (!["off", "lz4"].includes(p.compression)) throw new RangeError(`Unknown page codec ${p.compression}`);
  if (typeof p.measure !== "boolean") throw new TypeError("measure must be a boolean");
  return Object.freeze(p);
}

export function requiredCapabilities(policy) {
  return ["userfaultfd", ...(policy.compression === "lz4" ? ["lz4"] : [])];
}

// Positional arguments of native/pager.cc attach() after (memory, fd, primary).
export function pagerArguments(policy, modelSeed) {
  const contextual = policy.predictor === "contextual";
  const learned = contextual || policy.predictor === "first-order";
  const readAhead = policy.predictor !== "off";
  const ownership = policy.ownership !== "off";
  return [readAhead, policy.measure, policy.compression === "lz4", learned,
    policy.predictor === "window" ? policy.window : 2, contextual, ownership, modelSeed ?? null,
    policy.ownership === "logistic" ? "logistic" : "heuristic"];
}

export function pagerAttach(addon, policy) {
  if (typeof addon?.attach !== "function") throw new TypeError("Expected the native pager addon");
  return (memory, fd, primary, modelSeed) => addon.attach(memory, fd, primary, ...pagerArguments(policy, modelSeed));
}
