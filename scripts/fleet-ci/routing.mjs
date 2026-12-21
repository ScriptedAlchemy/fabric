import { appendFileSync } from "node:fs";

const armLabel = "fabric-jit-arm64";
const x64Label = "fabric-jit-x64";
const poolLimits = { [armLabel]: 4, [x64Label]: 2 };

export function chooseRunners(snapshot, { internal, main, smoke = false }, now) {
  let capacity;
  try { capacity = JSON.parse(snapshot); } catch {}
  const { at, free } = capacity ?? {};
  const fresh = Number.isSafeInteger(at) && at >= 0 && at <= now && now - at < 180_000;
  const valid = fresh && Object.keys(capacity).length === 2 && free && Object.keys(free).length === 2
    && Object.entries(poolLimits).every(([label, limit]) => {
      const count = free[label];
      return Number.isSafeInteger(count) && count >= 0 && count <= limit;
    });
  const slots = valid ? { ...free } : {};
  function take(...labels) {
    const label = labels.find(name => slots[name] > 0);
    if (label) slots[label]--;
    return label;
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

/** The Mac publishes the time it last saw its runner online. Main keeps hosted builds for signed previews. */
export function macRunner(seen, internal, now) {
  const at = /^\d+$/.test(seen ?? "") ? Number(seen) : NaN;
  return internal && at <= now && now - at < 180_000 ? "fabric-macos-arm64" : "macos-26";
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
    internal: env.INTERNAL_PR === "true", main: env.MAIN_FLEET === "true", smoke,
  }, Date.now());
  if (!smoke) {
    outputs.mac = macRunner(env.FABRIC_MAC_RUNNER, env.INTERNAL_PR === "true", Date.now());
    outputs.kernel = kernelRunner({ warmKernel }, {
      wasm: env.WASM_READY === "true", arm: env.ARM_READY === "true",
      largePages: env.LARGE_PAGES_READY === "true", x64: env.X64_READY === "true",
    });
  }
  for (const [name, runner] of Object.entries(outputs)) {
    console.log(name, runner);
    appendFileSync(env.GITHUB_OUTPUT, name + "=" + runner + "\n");
  }
}
