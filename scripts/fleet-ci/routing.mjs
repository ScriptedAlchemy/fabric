import { appendFileSync } from "node:fs";
import poolLimits from "./coordinator/slots.json" with { type: "json" };

const armLabel = "fabric-jit-arm64";
const x64Label = "fabric-jit-x64";

/**
 * The counts per pool in a fresh, well-formed snapshot from the coordinator, or none. A run on an older main can know
 * lower limits than the coordinator, so a higher count is lowered to the limit here.
 */
function counts(snapshot, now) {
  let capacity;
  try { capacity = JSON.parse(snapshot); } catch {}
  const { at, free } = capacity ?? {};
  const fresh = Number.isSafeInteger(at) && at >= 0 && at <= now && now - at < 180_000;
  const valid = fresh && Object.keys(capacity).length === 2 && free && Object.keys(free).length === 2
    && Object.keys(poolLimits).every(label => Number.isSafeInteger(free[label]) && free[label] >= 0);
  return valid ? Object.fromEntries(Object.entries(poolLimits).map(([label, limit]) => [label, Math.min(free[label], limit)])) : {};
}

// The most jobs one run sends to one pool before its kernel job routes the smoke tests.
const runShare = 4;
const smokeStep = "Recheck Fabric capacity before smoke tests";

/**
 * The places other runs have already used in each pool. Runs that route at the same moment read the same
 * snapshot, so a run also leaves room for every earlier one whose jobs GitHub does not list yet.
 */
export function placesTaken(runs, self) {
  const taken = { [armLabel]: 0, [x64Label]: 0 };
  for (const { id, jobs } of runs) {
    const earlier = id < self, listed = name => jobs.some(job => job.name.startsWith(name));
    const rechecking = jobs.some(job => job.name === "kernel" && job.steps?.some(step =>
      step.name === smokeStep && ["in_progress", "completed"].includes(step.status) && step.conclusion !== "skipped"));
    // A recheck sends at most one smoke test to each pool.
    const unlisted = !earlier ? 0 : !listed("checks") ? runShare : rechecking && !listed("smoke") ? 1 : 0;
    for (const label of Object.keys(taken)) {
      taken[label] += unlisted + jobs.filter(job => job.status === "queued" && job.labels.includes(label)).length;
    }
  }
  return taken;
}

/**
 * Takes a free slot first. With none, a job may wait for one of the pool's other places, but only when
 * `taken` says how many of those are left: a job cannot move to a hosted runner once it waits here.
 */
export function chooseRunners(snapshot, { internal, main, smoke = false, places, taken }, now) {
  const free = counts(snapshot, now);
  const total = taken ? counts(places, now) : {};
  const left = {};
  for (const label of [armLabel, x64Label]) left[label] = label in total ? total[label] - taken[label] : free[label] ?? 0;
  function take(...labels) {
    const open = labels.filter(name => left[name] > 0);
    const label = open.find(name => free[name] > 0) ?? open[0];
    if (label) { left[label]--; free[label]--; }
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

export function kernelRunner(routes, { wasm, arm, largePages, x64 }) {
  if (!wasm || !arm || !largePages) return "ubuntu-26.04-arm";
  if (!x64) return "ubuntu-26.04";
  return routes.warmKernel;
}

/** Every unfinished run of this workflow with its jobs, this run included. */
async function otherRuns({ GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_TOKEN }) {
  const signal = AbortSignal.timeout(45_000);
  async function get(path, retries = 2) {
    try {
      const response = await fetch(`${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/actions/${path}`,
        { signal, headers: { authorization: `Bearer ${GITHUB_TOKEN}`, accept: "application/vnd.github+json" } });
      if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
      return await response.json();
    } catch (error) {
      if (!retries || signal.aborted) throw error;
      return get(path, retries - 1);
    }
  }
  const lists = await Promise.all(["queued", "in_progress"].map(status => get(`workflows/unkernel.yml/runs?status=${status}&per_page=100`)));
  const ids = new Set(lists.flatMap(list => list.workflow_runs.map(run => run.id)));
  return Promise.all([...ids].map(async id => ({ id, jobs: (await get(`runs/${id}/jobs?per_page=100`)).jobs })));
}

if (import.meta.main) {
  const env = process.env;
  const smoke = process.argv[2] === "--smoke";
  const { warmKernel, ...outputs } = chooseRunners(env.FABRIC_RUNNERS, {
    internal: env.INTERNAL_PR === "true", main: env.MAIN_FLEET === "true", smoke, places: env.FABRIC_PLACES,
    taken: await otherRuns(env).then(runs => placesTaken(runs, Number(env.GITHUB_RUN_ID)), error => {
      console.log(`Using free slots only. Could not count waiting jobs: ${error.message}`);
    }),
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
