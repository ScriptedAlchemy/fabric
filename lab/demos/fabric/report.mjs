// Turn fabric trial receipts (RESULT lines from lab/demos/fabric/host.mjs) into one
// CSV row per trial phase with both endpoints' counters.
//   node lab/demos/fabric/report.mjs results.jsonl > fabric-trials.csv
import { readFileSync } from "node:fs";

const rows = readFileSync(process.argv[2], "utf8").trim().split("\n").map(line => JSON.parse(line));
const kernels = new Map(rows.filter(r => r.phase === "boot").map(r => [r.trial, r.kernelSha256]));
const policies = new Map(rows.filter(r => r.phase === "boot").map(r => [r.trial, r.policy]));
const bridges = new Map(rows.filter(r => r.phase === "final" && r.role === "primary").map(r => [r.trial, r.receipts]));
const endpoint = ["sent", "received", "invalidations", "readFaults", "writeFaults", "faultedPages", "waited", "waitNs",
  "prefetched", "windowIssued", "ownershipPredictions", "ownershipAudited", "ownershipCorrect",
  "ownershipMlObserved", "ownershipMlEvaluated", "ownershipMlBrierSum", "ownershipMlTrainingCount",
  "compressedSent", "rawSent", "wireBytesSent", "wireBytesReceived", "cpuUserUs", "cpuSystemUs"];
const header = ["trial", "phase", "predictor", "window", "ownership", "compression", "kernel_sha256", "primary_host", "secondary_host",
  "wall_ms", "guest_busy_jiffies_primary_host", "guest_busy_jiffies_secondary_host",
  ...endpoint.flatMap(k => [`primary_${k}`, `secondary_${k}`]), "control_bytes_primary_to_secondary", "control_bytes_secondary_to_primary",
  "paging_bytes_primary_to_secondary", "paging_bytes_secondary_to_primary", "detail"];
console.log(header.join(","));
for (const r of rows) {
  if (r.role !== "primary" || r.phase === "final") continue;
  const policy = policies.get(r.trial) ?? {};
  const [control, paging] = bridges.get(r.trial) ?? [];
  const hosts = rows.find(x => x.trial === r.trial && x.phase === "boot")?.hosts ?? {};
  const value = v => v === undefined || v === null ? "" : v;
  const detail = r.output ?? (r.objectsMatched ? `${r.objectsMatched} objects matched native hashes` : "");
  console.log([r.trial, r.phase, policy.predictor, policy.window, policy.ownership, policy.compression, kernels.get(r.trial), hosts.primary, hosts.secondary,
    r.wallMs.toFixed(1), r.guestBusyJiffies.primaryHost, r.guestBusyJiffies.secondaryHost,
    ...endpoint.flatMap(k => [value(r.primary?.[k]), value(r.secondary?.[k])]),
    value(control?.sent), value(control?.received), value(paging?.sent), value(paging?.received),
    JSON.stringify(detail)].join(","));
}
