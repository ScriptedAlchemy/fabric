import { appendFileSync } from "node:fs";

import { knownLabels } from "./availability.mjs";

export function chooseRunners(snapshot, internal, now) {
  let ready;
  try { ready = JSON.parse(snapshot); } catch {}
  const fresh = internal && Number.isSafeInteger(ready?.at) && ready.at <= now && now - ready.at < 180_000;
  const valid = fresh && Array.isArray(ready.labels) && ready.labels.every(label => knownLabels.includes(label))
    && new Set(ready.labels).size === ready.labels.length;
  const available = label => valid && ready.labels.includes(label);
  const arm = available("fabric-pr-arm64");
  const x64 = available("fabric-pr-x64");
  return {
    checks: ["fabric-linux", "fabric-pr-x64"].find(available) ?? "ubuntu-26.04",
    helpers: arm ? "fabric-pr-arm64" : "ubuntu-26.04-arm",
    fleet: ["fabric-fleet", "fabric-linux", "fabric-pr-arm64"].find(available) ?? "ubuntu-24.04-arm",
    arm: arm ? "fabric-pr-arm64" : "ubuntu-24.04-arm",
    x64: x64 ? "fabric-pr-x64" : "ubuntu-24.04",
  };
}

export function kernelRunner(routes, { wasm, arm, largePages, x64 }) {
  if (!wasm || !arm || !largePages) return "ubuntu-26.04-arm";
  if (!x64) return "ubuntu-26.04";
  if (routes.arm === "fabric-pr-arm64") return routes.arm;
  if (routes.x64 === "fabric-pr-x64") return routes.x64;
  return "ubuntu-26.04-arm";
}

if (import.meta.main) {
  const { FABRIC_RUNNERS, INTERNAL_PR, GITHUB_OUTPUT } = process.env;
  const routes = chooseRunners(FABRIC_RUNNERS, INTERNAL_PR === "true", Date.now());
  const { arm, x64 } = routes;
  const smoke = process.argv[2] === "--smoke";
  const outputs = smoke ? { arm, x64 } : routes;
  if (!smoke) outputs.kernel = kernelRunner(routes, {
    wasm: process.env.WASM_READY === "true", arm: process.env.ARM_READY === "true",
    largePages: process.env.LARGE_PAGES_READY === "true", x64: process.env.X64_READY === "true",
  });
  for (const [name, runner] of Object.entries(outputs)) {
    console.log(name, runner);
    appendFileSync(GITHUB_OUTPUT, name + "=" + runner + "\n");
  }
}
