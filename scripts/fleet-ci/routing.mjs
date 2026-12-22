import { appendFileSync } from "node:fs";

const armLabel = "fabric-live-arm64";
const x64Label = "fabric-live-x64";

/** Whether the live Spans start jobs, by a signal their dispatcher published within the last three minutes. */
function takesJobs(signal, now) {
  let value;
  try { value = JSON.parse(signal); } catch {}
  const { at, up } = value ?? {};
  return up === true && Number.isSafeInteger(at) && at >= 0 && at <= now && now - at < 180_000;
}

/** Chooses once for the whole run. A job cannot move to another runner after GitHub has queued it. */
export function chooseRunners(signal, { internal, main, wasm, arm, largePages, x64 }, now) {
  const live = takesJobs(signal, now), pull = live && internal, tests = live && (internal || main);
  return {
    checks: tests ? x64Label : "ubuntu-26.04",
    fleet: tests ? armLabel : "ubuntu-24.04-arm",
    smokeArm: tests ? armLabel : "ubuntu-24.04-arm",
    smokeX64: tests ? x64Label : "ubuntu-24.04",
    // These two make files that main's signed preview ships, so main builds them on GitHub's machines.
    helpers: pull ? armLabel : "ubuntu-26.04-arm",
    // A file missing from the caches needs a Docker build. Only an ARM64 machine builds all of them.
    kernel: !wasm || !arm || !largePages ? "ubuntu-26.04-arm" : !x64 ? "ubuntu-26.04" : pull ? armLabel : "ubuntu-26.04-arm",
  };
}

if (import.meta.main) {
  const env = process.env, yes = name => env[name] === "true";
  const runners = chooseRunners(env.FABRIC_LIVE_SPAN, {
    internal: yes("INTERNAL_PR"), main: yes("MAIN_FLEET"),
    wasm: yes("WASM_READY"), arm: yes("ARM_READY"), largePages: yes("LARGE_PAGES_READY"), x64: yes("X64_READY"),
  }, Date.now());
  for (const [name, runner] of Object.entries(runners)) {
    console.log(name, runner);
    appendFileSync(env.GITHUB_OUTPUT, name + "=" + runner + "\n");
  }
}
