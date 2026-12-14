import assert from "node:assert/strict";
import { parseArgs } from "node:util";

export const MiB = 1024 * 1024;

export function measurementPlan(args) {
  const { values } = parseArgs({ args, options: {
    topology: { type: "string" }, cases: { type: "string", multiple: true },
    rounds: { type: "string", default: "5" }, cpus: { type: "string", default: "4" },
    "memory-mib": { type: "string", default: "4096" },
  } });
  const { cases, topology } = values;
  assert.ok(topology && cases?.length, "Pass --topology FILE and --cases COUNT,MiB,KiB or archive");
  assert.equal(new Set(cases).size, cases.length, "Duplicate measurement case");
  const cpus = Number(values.cpus), memoryMiB = Number(values["memory-mib"]), rounds = Number(values.rounds);
  assert.ok(Number.isInteger(cpus) && cpus > 0 && cpus <= 4);
  assert.ok(Number.isInteger(memoryMiB) && memoryMiB > 0 && memoryMiB <= 4096);
  assert.ok(Number.isInteger(rounds) && rounds > 0);
  const plans = cases.map(item => {
    if (item === "archive") return { kind: "archive", producers: 1, bytes: 0, block: 0 };
    const parts = item.split(",");
    const [producers, size, chunk] = parts.map(Number);
    assert.ok(parts.length === 3 && [1, 8, 32].includes(producers) && Number.isInteger(size) && size > 0 && size <= 512);
    assert.ok([16, 64, 256, 1024].includes(chunk) && (size * 1024) % chunk === 0);
    return { kind: "stream", producers, bytes: size * MiB, block: chunk * 1024 };
  });
  return { topology, cases, plans, cpus, memoryMiB, rounds, usesArchives: plans.some(plan => plan.kind === "archive") };
}
