import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { localMembership } from "../../packages/cli/src/local-membership.ts";

const execute = promisify(execFile);
const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
const compiler = fileURLToPath(new URL("../../packages/bench/src/workspace-build.ts", import.meta.url));
const source = fileURLToPath(new URL("../../packages/contract/", import.meta.url));
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const root = await mkdtemp(join(tmpdir(), "fabric-workspace-demo-"));
const membership = localMembership(root);
const stop = new AbortController();
const cancel = () => stop.abort();
process.once("SIGINT", cancel);
process.once("SIGTERM", cancel);

async function worktree(name, job) {
  const cwd = join(root, name);
  const contract = join(cwd, "packages", "contract");
  await mkdir(contract, { recursive: true });
  await execute("git", ["init", "--quiet"], { cwd, env: gitEnv });
  await cp(join(source, "src"), join(contract, "src"), { recursive: true });
  await cp(join(source, "package.json"), join(contract, "package.json"));
  const stage = basename(await mkdtemp(join(cwd, ".fabric-workspace-bench-")));
  await writeFile(join(cwd, "build.sh"), `set -eu
worktree=$(git rev-parse --show-toplevel)
proof=$(node ${quote(compiler)} cold ${quote(stage)} ${job})
printf '%s build %s\\n' "${"$"}{worktree##*/}" "$proof"
`);
  return { cwd, artifact: join(cwd, stage, `job-${job}`, "out", stage, `job-${job}`, "entry.mjs") };
}

try {
  const [alpha, beta] = await Promise.all([worktree("alpha", 0), worktree("beta", 1)]);
  stop.signal.throwIfAborted();
  const seed = await membership.up("alpha", { alpha: alpha.cwd });
  await membership.join("alpha", "beta", { beta: beta.cwd });
  await membership.call("beta", "approve", seed, "--workspace-commands");
  console.log("alpha owns /workspace/alpha; beta owns /workspace/beta");
  const input = [
    "workspaces",
    "cd /workspace/alpha",
    "sh build.sh &",
    "cd /workspace/beta",
    "sh build.sh &",
    "wait",
    "exit",
  ];
  console.log("$ fabric shell");
  for (const line of input) console.log(`> ${line}`);
  const child = membership.shell("alpha", [], {
    signal: AbortSignal.any([stop.signal, AbortSignal.timeout(15_000)]),
  });
  const closed = once(child, "close");
  let output = "", errors = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { output += chunk; process.stdout.write(chunk); });
  child.stderr.setEncoding("utf8").on("data", chunk => { errors += chunk; });
  child.stdin.on("error", () => {});
  child.stdin.end(input.join("\n") + "\n");
  assert.equal((await closed)[0], 0, errors);
  assert.match(output, /^alpha\nbeta\n/);
  const receipts = [...output.matchAll(/^(alpha|beta) build ([a-f0-9]{64})$/gm)];
  assert.deepEqual(receipts.map(match => match[1]).sort(), ["alpha", "beta"]);
  assert.equal(new Set(receipts.map(match => match[2])).size, 2);
  for (const { artifact } of [alpha, beta]) {
    assert.match(await readFile(artifact, "utf8"), /export const buildVersion = 1;/);
  }
  console.log("Verified emitted JavaScript in both Git worktrees.");
} finally {
  process.removeListener("SIGINT", cancel);
  process.removeListener("SIGTERM", cancel);
  try { await membership.close(); }
  finally { await rm(root, { recursive: true, force: true }); }
}
