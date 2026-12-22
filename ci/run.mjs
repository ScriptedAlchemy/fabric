import { execFile } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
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
  const { stdout } = await exec("gh", ["api", `repos/${repository}/${path}`, ...fields]);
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

export async function runPullRequest(number, { only = Object.keys(jobs), report = false, state = join(homedir(), ".local/share/fabric-ci/pipeline"), signal } = {}) {
  const pull = await github(`pulls/${number}`);
  const { base, head } = pullRequestCommits(pull, repository, await tips([pull.base.ref, pull.head.ref], signal));
  console.log(`#${number} at ${head} merged into ${pull.base.ref} at ${base}`);
  const status = (name, body) => report && github(`statuses/${head}`, { context: `fabric/${name}`, ...body });
  await using source = await checkout({ number, base, head }, resolve(state), signal);
  await using fabric = createFabric({ project: source.directory });
  const results = await Promise.all(only.map(async name => {
    const { steps, ...resources } = jobs[name];
    await status(name, { state: "pending", description: "running on Fabric" });
    const started = Date.now();
    let id;
    const result = await fabric.run("bash", ["-c", guestScript(steps)], {
      ...resources, placement: "fleet", network: "direct", user: "0:0", deadline: "30m", signal,
      onRecord(record) { if (record.type === "registered") console.log(`${name} is Fabric job ${id = record.id}`); },
    }).then(value => ({ ...outcome(value), output: value.stdout.toString().slice(-3000) + value.stderr.toString().slice(-3000) }),
      error => ({ ...outcome({ id, cancelled: signal?.aborted }), output: String(error?.message ?? error) }));
    await status(name, { state: result.state, description: result.description });
    console.log(`${result.state} ${name} in ${Math.round((Date.now() - started) / 1000)} s: ${result.description}`);
    if (result.state !== "success") console.log(result.output);
    return result;
  }));
  return results.every(result => result.state === "success");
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
