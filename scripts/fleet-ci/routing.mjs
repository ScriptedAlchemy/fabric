import { appendFileSync } from "node:fs";

import { knownLabels } from "./availability.mjs";

const labels = new Set(Object.values(knownLabels));

export function chooseRunners(snapshot, internal, now, cache) {
  let ready;
  try { ready = JSON.parse(snapshot); } catch {}
  const fresh = internal && Number.isSafeInteger(ready?.at) && ready.at <= now && now - ready.at < 180_000;
  const valid = fresh && Array.isArray(ready.labels) && ready.labels.every(label => labels.has(label))
    && new Set(ready.labels).size === ready.labels.length;
  const available = label => valid && ready.labels.includes(label);
  const arm = available(knownLabels.arm);
  const portable = available(knownLabels.portable);
  return {
    checks: portable ? knownLabels.portable : "ubuntu-26.04",
    kernel: kernelRunner(portable, cache),
    helpers: arm ? knownLabels.arm : "ubuntu-26.04-arm",
    fleet: [knownLabels.fleet, knownLabels.portable].find(available) ?? "ubuntu-24.04-arm",
    arm: arm ? knownLabels.arm : "ubuntu-24.04-arm",
    x64: available(knownLabels.x64) ? knownLabels.x64 : "ubuntu-24.04",
  };
}

function kernelRunner(portable, { wasm, arm, largePages, x64 }) {
  if (!wasm || !arm || !largePages) return "ubuntu-26.04-arm";
  if (!x64) return "ubuntu-26.04";
  return portable ? knownLabels.portable : "ubuntu-26.04-arm";
}

if (import.meta.main) {
  const { FABRIC_RUNNERS, INTERNAL_PR, GITHUB_OUTPUT } = process.env;
  const routes = chooseRunners(FABRIC_RUNNERS, INTERNAL_PR === "true", Date.now(), {
    wasm: process.env.WASM_READY === "true", arm: process.env.ARM_READY === "true",
    largePages: process.env.LARGE_PAGES_READY === "true", x64: process.env.X64_READY === "true",
  });
  const { arm, x64 } = routes;
  const outputs = process.argv[2] === "--smoke" ? { arm, x64 } : routes;
  for (const [name, runner] of Object.entries(outputs)) {
    console.log(name, runner);
    appendFileSync(GITHUB_OUTPUT, name + "=" + runner + "\n");
  }
}
