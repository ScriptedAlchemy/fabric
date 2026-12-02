import { createOwnershipModel } from "../ownership-model.mjs";
import { normalizePolicy } from "./policy.mjs";

/**
 * The fabric guest's page-ownership learner, seen through the same portable
 * model that ./ownershipModel exports. `weights()` snapshots the primary
 * pager's coefficients and learned grant costs; `weights({ atBoot: true })` returns those it
 * started from (restored from modelPath, else zero). `open()` runs them on the
 * CPU or a WebGPU device. `model` reports SQLite restore and checkpoint counts
 * when modelPath is set.
 */
export function fabricOwnership(pager, policy, model) {
  const { ownership } = normalizePolicy(policy);
  const weights = ({ atBoot = false } = {}) => {
    if (typeof pager?.ownershipWeights !== "function") throw new Error("This pager does not expose ownership weights");
    return pager.ownershipWeights(atBoot);
  };
  return {
    policy: ownership,
    learning: ownership === "logistic",
    model,
    weights,
    open: (options = {}) => createOwnershipModel({ ...options, weights: weights() }),
  };
}
