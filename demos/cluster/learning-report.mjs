import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";

const [primary, secondary] = process.argv.slice(2);
if (!primary || !secondary) throw new Error("Expected primary and secondary benchmark log paths");
const fields = ["modelObservations", "modelEvaluated", "modelCorrect", "learnedIssued", "ownershipPredictions",
  "ownershipAudited", "ownershipCorrect", "ownershipMlEvaluated", "ownershipMlBrierSum", "wireBytesSent", "wireBytesReceived"];
console.log(["role", "phase", "fromMs", "toMs", ...fields, "ownershipMlTrainingCount", "modelRestored"].join(","));
const boundaries = [];
for (const [role, path] of [["primary", primary], ["secondary", secondary]]) {
  let start, last, phase = "boot", boundary = 0;
  function emit() {
    if (!last || !start || last.timeMs === start.timeMs) return;
    const values = fields.map(k => last[k] === undefined ? "" : last[k] - (start[k] ?? 0));
    console.log([role, phase, start.timeMs, last.timeMs, ...values, last.ownershipMlTrainingCount ?? "", last.modelRestored ?? ""].join(","));
    start = last;
  }
  for await (const line of createInterface({ input: createReadStream(path), crlfDelay: Infinity })) {
    if (role === "primary" && (line.startsWith("WORKLOAD ") || line.startsWith("PROOF "))) {
      const entering = line.startsWith("WORKLOAD ");
      const { timeMs, phase: name } = JSON.parse(line.slice(entering ? 9 : 6));
      const event = { timeMs, phase: entering ? name : "after-" + name };
      boundaries.push(event);
      emit();
      phase = event.phase;
    }
    if (!line.startsWith("LEARNING ")) continue;
    let observation;
    try { observation = JSON.parse(line.slice(9)); }
    catch (error) { if (line.endsWith("}")) throw error; continue; }
    if (role === "secondary") {
      while (boundary < boundaries.length && observation.timeMs >= boundaries[boundary].timeMs) {
        emit();
        phase = boundaries[boundary++].phase;
      }
    }
    last = observation;
    start ??= observation;
    if (last.timeMs - start.timeMs >= 60_000) emit();
  }
  emit();
}
