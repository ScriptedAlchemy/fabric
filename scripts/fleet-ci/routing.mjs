import { appendFileSync } from "node:fs";

const armLabel = "fabric-live-arm64";
const x64Label = "fabric-live-x64";
const signalLifetimeMs = 180_000;

function takesJobs(signal, now) {
  let value;
  try { value = JSON.parse(signal); } catch {}
  const { at, up } = value ?? {};
  return up === true && Number.isSafeInteger(at) && at >= 0 && at <= now && now - at < signalLifetimeMs;
}

function dockerBuilder({ wasm, arm, largePages, x64 }) {
  if (!wasm || !arm || !largePages) return "ubuntu-26.04-arm";
  if (!x64) return "ubuntu-26.04";
}

export function chooseRunners(signal, { internal, main, ...cached }, now) {
  const live = takesJobs(signal, now), tests = live && (internal || main), unsignedBuilds = live && internal;
  return {
    checks: tests ? x64Label : "ubuntu-26.04",
    fleet: tests ? armLabel : "ubuntu-24.04-arm",
    smokeArm: tests ? armLabel : "ubuntu-24.04-arm",
    smokeX64: tests ? x64Label : "ubuntu-24.04",
    helpers: unsignedBuilds ? armLabel : "ubuntu-26.04-arm",
    kernel: dockerBuilder(cached) ?? (unsignedBuilds ? armLabel : "ubuntu-26.04-arm"),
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
