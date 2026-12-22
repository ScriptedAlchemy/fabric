import { execFile } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { parseArgs, promisify } from "node:util";
import { createFabric } from "@fabric/cli/sdk";
import { guestScript, jobs, outcome, pullRequestCommits } from "./pipeline.mjs";

// Run Fabric's CI for one pull request on the fleet, and with --report post each job as a commit status.
//   node ci/run.mjs --pr 74 [--job checks ...] [--state DIR] [--report]
// Run this from a trusted checkout. The pull request's code runs only inside guests, and its own ci/ is ignored.
// SIGINT or SIGTERM cancels the guests, settles the statuses and removes the checkout.
const repository = "ScriptedAlchemy/fabric";
const url = `https://github.com/${repository}`;
const exec = promisify(execFile);

async function github(path, body) {
  const fields = Object.entries(body ?? {}).flatMap(([key, value]) => ["-f", `${key}=${value}`]);
  const { stdout } = await exec("gh", ["api", `repos/${repository}/${path}`, ...fields], { timeout: 30_000 });
  return JSON.parse(stdout);
}

/** The commit each branch points at now, by branch name. */
async function tips(branches, signal) {
  const { stdout } = await exec("git", ["ls-remote", url, ...branches.map(branch => `refs/heads/${branch}`)], { signal });
  return Object.fromEntries(stdout.trim().split("\n").filter(Boolean).map(line => {
    const [sha, ref] = line.split("\t");
    return [ref.slice("refs/heads/".length), sha];
  }));
}

/** A shallow checkout of HEAD merged into BASE, as GitHub would test it. Disposing it removes the checkout. */
async function checkout({ number, base, head }, state, signal) {
  const mirror = join(state, "repository.git"), directory = join(state, `pr-${number}-${process.pid}`);
  const ref = `refs/ci/${number}-${process.pid}`;
  const git = async (...args) => (await exec("git", ["-C", mirror, ...args], { signal })).stdout.trim();
  const source = { directory, async [Symbol.asyncDispose]() {
    await rm(directory, { recursive: true, force: true });
    await exec("git", ["-C", mirror, "update-ref", "-d", ref]).catch(() => {});
  } };
  try {
    await mkdir(state, { recursive: true, mode: 0o700 });
    await exec("git", ["init", "-q", "--bare", mirror], { signal });
    await git("fetch", "-q", "--no-tags", url, base, head);
    const tree = await git("merge-tree", "--write-tree", base, head);
    const commit = await git("-c", "user.name=Fabric CI", "-c", "user.email=ci@localhost", "commit-tree", tree, "-p", base, "-p", head, "-m", `Test #${number}`);
    await git("update-ref", ref, commit);
    // A plain clone of its own: a linked worktree fails to unpack in the guest, and the job sees nothing of the mirror.
    await exec("git", ["init", "-q", directory], { signal });
    await exec("git", ["-C", directory, "fetch", "-q", "--depth=1", `file://${mirror}`, ref], { signal });
    await exec("git", ["-C", directory, "checkout", "-q", "--detach", "FETCH_HEAD"], { signal });
    return source;
  } catch (error) {
    await source[Symbol.asyncDispose]();
    throw error;
  }
}

/** The images these jobs pin must be on this submitter: an image ID names nothing a registry can serve. */
export async function requireImages(names, inspect = image => exec("docker", ["image", "inspect", "--format", "{{.Id}}", image], { timeout: 30_000 })) {
  const missing = [];
  for (const [image, uses] of Map.groupBy(names, name => jobs[name].image)) {
    try { await inspect(image); }
    catch (error) { missing.push(`${uses.join(", ")}: ${image} (${jobs[uses[0]].platform}): ${String(error.stderr || error.message).trim()}`); }
  }
  if (missing.length) {
    throw new Error(`Docker on this machine cannot inspect a runner image. Nothing was started. Load or build it as docs/operators/fleet-ci.md describes.\n${missing.join("\n")}`);
  }
}

/**
 * Run the jobs at once and post each result. A job that fails, or whose status cannot be posted, leaves the others running.
 * True only if every job passed and every result reached GitHub.
 */
export async function runJobs(names, { run, post, signal, log = console.log, pause = (milliseconds, stop) => setTimeout(milliseconds, undefined, { signal: stop }).catch(() => {}) }) {
  /** Resolves to the last error if GitHub refuses the status three times. */
  const status = async (name, body) => {
    for (let attempt = 1; ; attempt++) {
      try { await post(name, body); return; }
      catch (error) {
        if (attempt === 3) return error;
        // A cancelled run still waits here, so its last statuses get a fair chance.
        await pause(2_000 * attempt);
      }
    }
  };
  const results = await Promise.all(names.map(async name => {
    // The final status replaces this one, so a failure here only delays the news.
    const unannounced = await status(name, { state: "pending", description: "running on Fabric" });
    if (unannounced) log(`${name}: could not post its pending status: ${unannounced.message}`);
    const started = Date.now();
    const attempt = async () => {
      let id;
      try {
        const value = await run(name, record => { if (record.type === "registered") log(`${name} is Fabric job ${id = record.id}`); });
        return { ...outcome(value), output: [value.stdout, value.stderr].map(bytes => bytes.toString().slice(-3000)).join("") + value.diagnostics.slice(-3000) };
      } catch (error) {
        return { ...outcome({ id, cancelled: signal?.aborted }), output: String(error?.message ?? error) };
      }
    };
    let result = await attempt();
    for (let retries = 2; result.neverStarted && retries && !signal?.aborted; retries--) {
      log(`${name}: ${result.description}. Trying again in 30 s.\n${result.output}`);
      await pause(30_000, signal);
      if (!signal?.aborted) result = await attempt();
    }
    log(`${result.state} ${name} in ${Math.round((Date.now() - started) / 1000)} s: ${result.description}`);
    if (result.state !== "success") log(result.output);
    return { name, state: result.state, unposted: await status(name, { state: result.state, description: result.description }) };
  }));
  for (const { name, state, unposted } of results) {
    if (unposted) log(`${name} ended in ${state}, but GitHub does not show it. Its status could not be posted: ${unposted.message}`);
  }
  return results.every(result => result.state === "success" && !result.unposted);
}

export async function runPullRequest(number, { only = Object.keys(jobs), report = false, state = join(homedir(), ".local/share/fabric-ci/pipeline"), signal } = {}) {
  await requireImages(only);
  const pull = await github(`pulls/${number}`);
  const { base, head } = pullRequestCommits(pull, repository, await tips([pull.base.ref, pull.head.ref], signal));
  console.log(`#${number} at ${head} merged into ${pull.base.ref} at ${base}`);
  await using source = await checkout({ number, base, head }, resolve(state), signal);
  await using fabric = createFabric({ project: source.directory });
  return await runJobs(only, {
    signal,
    async post(name, body) { if (report) await github(`statuses/${head}`, { context: `fabric/${name}`, ...body }); },
    run(name, onRecord) {
      const { steps, ...resources } = jobs[name];
      return fabric.run("bash", ["-c", guestScript(steps)],
        { ...resources, placement: "fleet", network: "direct", user: "0:0", deadline: "30m", signal, onRecord });
    },
  });
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    pr: { type: "string" }, job: { type: "string", multiple: true }, state: { type: "string" }, report: { type: "boolean" },
  } });
  const unknown = values.job?.find(name => !Object.hasOwn(jobs, name));
  if (!/^\d+$/.test(values.pr ?? "") || unknown) {
    console.error(`Usage: run.mjs --pr NUMBER [--job ${Object.keys(jobs).join("|")} ...] [--state DIR] [--report]`);
    process.exit(2);
  }
  const cancel = new AbortController();
  for (const name of ["SIGINT", "SIGTERM"]) process.once(name, () => cancel.abort(new Error(`Cancelled by ${name}.`)));
  const passed = await runPullRequest(Number(values.pr), {
    ...(values.job && { only: values.job }), ...(values.state && { state: values.state }), report: !!values.report, signal: cancel.signal,
  });
  if (!passed) process.exitCode = 1;
}
