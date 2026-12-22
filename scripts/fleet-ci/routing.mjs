import { appendFileSync } from "node:fs";
import poolLimits from "./coordinator/slots.json" with { type: "json" };

const armLabel = "fabric-jit-arm64";
const x64Label = "fabric-jit-x64";

/** The counts per pool in a fresh, well-formed snapshot from the coordinator, or none. */
function counts(snapshot, now) {
  let capacity;
  try { capacity = JSON.parse(snapshot); } catch {}
  const { at, free } = capacity ?? {};
  const fresh = Number.isSafeInteger(at) && at >= 0 && at <= now && now - at < 180_000;
  const valid = fresh && Object.keys(capacity).length === 2 && free && Object.keys(free).length === 2
    && Object.entries(poolLimits).every(([label, limit]) => {
      const count = free[label];
      return Number.isSafeInteger(count) && count >= 0 && count <= limit;
    });
  return valid ? { ...free } : {};
}

/** Takes a free slot first. With none, a job may queue behind the CI jobs the fleet runs now. */
export function chooseRunners(snapshot, { internal, main, smoke = false, queue }, now) {
  const places = [counts(snapshot, now), counts(queue, now)];
  function take(...labels) {
    for (const left of places) {
      const label = labels.find(name => left[name] > 0);
      if (label) { left[label]--; return label; }
    }
  }
  if (smoke) {
    return {
      arm: (internal && take(armLabel)) || "ubuntu-24.04-arm",
      x64: (internal && take(x64Label)) || "ubuntu-24.04",
    };
  }
  return {
    checks: (internal && take(x64Label, armLabel)) || "ubuntu-26.04",
    helpers: (internal && take(armLabel)) || "ubuntu-26.04-arm",
    fleet: ((internal || main) && take(armLabel, x64Label)) || "ubuntu-24.04-arm",
    warmKernel: (internal && take(armLabel, x64Label)) || "ubuntu-26.04-arm",
  };
}

export function kernelRunner(routes, { wasm, arm, largePages, x64 }) {
  if (!wasm || !arm || !largePages) return "ubuntu-26.04-arm";
  if (!x64) return "ubuntu-26.04";
  return routes.warmKernel;
}

if (import.meta.main) {
  const env = process.env;
  const smoke = process.argv[2] === "--smoke";
  const { warmKernel, ...outputs } = chooseRunners(env.FABRIC_RUNNERS, {
    internal: env.INTERNAL_PR === "true", main: env.MAIN_FLEET === "true", smoke, queue: env.FABRIC_QUEUE,
  }, Date.now());
  if (!smoke) outputs.kernel = kernelRunner({ warmKernel }, {
    wasm: env.WASM_READY === "true", arm: env.ARM_READY === "true",
    largePages: env.LARGE_PAGES_READY === "true", x64: env.X64_READY === "true",
  });
  for (const [name, runner] of Object.entries(outputs)) {
    console.log(name, runner);
    appendFileSync(env.GITHUB_OUTPUT, name + "=" + runner + "\n");
  }
}
