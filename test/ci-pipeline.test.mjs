import "./private-home.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { guestScript, jobs, jobScript, outcome, pullRequestCommits } from "../ci/pipeline.mjs";

const bash = (script, options = {}) => spawnSync("bash", ["-c", script], { encoding: "utf8", ...options });
const kernel = jobs["smoke-x64"].steps.find(step => step.name?.includes("kernel"));

test("each step runs with its arguments exactly as written, and the first failure stops the job and names its step", () => {
  const awkward = "it's \"$HOME\" `id` $(id)\nsecond line";
  const result = bash(jobScript([
    ["printf", "%s|", awkward, ""],
    { name: "a shell step", script: "echo shell; exit 7" },
    ["echo", "never runs"],
  ]));
  assert.equal(result.status, 7);
  assert.equal(result.stdout, `${awkward}||shell\n`);
  assert.match(result.stderr, /^::: printf/m);
  assert.equal(result.stderr.match(/^failed: .*$/gm).join("\n"), "failed: a shell step");
  assert.doesNotMatch(result.stdout + result.stderr, /never runs/);
});

test("a failing pipeline inside a script step fails the step", () => {
  const result = bash(jobScript([{ name: "pipe", script: "false | true" }, ["true"]]));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^failed: pipe$/m);
});

test("the guest hands the job to an unprivileged shell that cannot reach private networks", () => {
  for (const [name, { steps }] of Object.entries(jobs)) {
    const script = guestScript(steps);
    assert.equal(spawnSync("bash", ["-n", "-c", script]).status, 0, name);
    for (const range of ["10.0.0.0/8", "100.64.0.0/10", "169.254.0.0/16", "172.16.0.0/12", "192.168.0.0/16"]) assert.match(script, new RegExp(`\\b${range.replaceAll(".", "\\.")}\\b`), name);
    const last = script.slice(script.indexOf("\nexec ") + 1);
    assert.match(last, /^exec setpriv --reuid=runner --regid=runner --init-groups --no-new-privs env HOME=\/home\/runner CI=true bash -c '/);
    // Bash itself unquotes the final argument, so this checks the quoting, not a copy of it.
    const unquoted = spawnSync("bash", ["-c", 'eval "set -- ${1#exec }"; printf %s "${!#}"', "bash", last], { encoding: "utf8" });
    assert.equal(unquoted.stdout, jobScript(steps), name);
  }
});

test("only a confirmed exit 0 passes, and an unconfirmed outcome is an error that is not retried", () => {
  const id = "0123abcd-0000-4000-8000-000000000000";
  const settled = (state, exitCode) => ({ type: "settled", id, state, clipped: { stdout: false, stderr: false }, ...(exitCode !== undefined && { exitCode }) });
  assert.deepEqual(outcome({ id, settled: settled("succeeded", 0) }), { state: "success", description: "passed · fabric explain 0123abcd" });
  assert.deepEqual(outcome({ id, settled: settled("failed", 1), stderr: Buffer.from("::: npm test\nfailed: npm ci\nfailed: npm test\n") }),
    { state: "failure", description: "failed: npm test · fabric explain 0123abcd" });
  assert.deepEqual(outcome({ id, settled: settled("failed", 3), stderr: "" }), { state: "failure", description: "exit 3 · fabric explain 0123abcd" });
  for (const state of ["unknown", "lost", "killed", "queued", "refused", "cancelled", "detached", "failed"]) {
    const result = outcome({ id, settled: settled(state), stderr: "failed: npm test\n" });
    assert.equal(result.state, "error", state);
    assert.match(result.description, new RegExp(`^${state}, outcome unconfirmed, not retried`));
  }
  assert.deepEqual(outcome({}), { state: "error", description: "no outcome, not retried" });
  assert.deepEqual(outcome({ id, cancelled: true }), { state: "error", description: "cancelled, not retried · fabric explain 0123abcd" });
  const long = outcome({ id, settled: settled("failed", 1), stderr: `failed: ${"x".repeat(400)}\n` });
  assert.ok(long.description.length <= 140);
});

test("a pull request from a fork is refused, and its commits come from the branch tips Git reports", () => {
  const pull = (owner, sha = "stale") => ({ number: 9, base: { ref: "main" }, head: { ref: "topic", sha, repo: owner && { full_name: owner } } });
  const tips = { main: "b".repeat(40), topic: "c".repeat(40) };
  assert.throws(() => pullRequestCommits(pull("someone/fabric"), "owner/fabric", tips), /#9 comes from someone\/fabric\. Its code never reaches the fleet/);
  assert.throws(() => pullRequestCommits(pull(null), "owner/fabric", tips), /deleted repository/);
  assert.deepEqual(pullRequestCommits(pull("owner/fabric", "a".repeat(40)), "owner/fabric", tips), { base: tips.main, head: tips.topic });
  assert.throws(() => pullRequestCommits(pull("owner/fabric"), "owner/fabric", { main: tips.main }), /no longer reports/);
});

test("every job pins its image by ID, and ARM64 jobs stay off Linux hosts", () => {
  for (const [name, job] of Object.entries(jobs)) {
    assert.match(job.image, /^sha256:[0-9a-f]{64}$/, name);
    if (job.platform === "linux/arm64") assert.ok(job.requires.includes("host=macos"), name);
  }
});

function kernelCheckout(matches) {
  const directory = mkdtempSync(join(tmpdir(), "fabric-ci-kernel-"));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const git = (...args) => execFileSync("git", ["-C", directory, ...args], { env, encoding: "utf8" });
  for (const path of ["scripts/fleet-ci", ".github/kernel", "third_party/unkernel"]) mkdirSync(join(directory, path), { recursive: true });
  copyFileSync(new URL("../scripts/fleet-ci/kernel-inputs.mjs", import.meta.url), join(directory, "scripts/fleet-ci/kernel-inputs.mjs"));
  writeFileSync(join(directory, "third_party/unkernel/source.c"), "int main;\n");
  writeFileSync(join(directory, "package-lock.json"), JSON.stringify({ packages: { "node_modules/unkernel": { version: "1", resolved: "r", integrity: "i" } } }));
  const sums = [];
  for (const file of ["unkernel.wasm", "unkernel-memory64.wasm"]) {
    const bytes = Buffer.from(`kernel ${file}`);
    writeFileSync(join(directory, `.github/kernel/${file}.gz`), gzipSync(bytes));
    sums.push(`${execFileSync("sha256sum", { input: bytes, encoding: "utf8" }).split(" ")[0]}  build/${file}`);
  }
  writeFileSync(join(directory, ".github/kernel/SHA256SUMS"), sums.join("\n") + "\n");
  writeFileSync(join(directory, ".github/kernel/inputs"), "0".repeat(64) + "\n");
  git("init", "-q");
  git("add", ".");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "seed");
  if (matches) {
    const output = join(directory, "output");
    execFileSync(process.execPath, ["scripts/fleet-ci/kernel-inputs.mjs"], { cwd: directory, env: { ...env, GITHUB_OUTPUT: output } });
    writeFileSync(join(directory, ".github/kernel/inputs"), readFileSync(output, "utf8").match(/^digest=(.*)$/m)[1] + "\n");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", "match");
  }
  return { directory, env, [Symbol.dispose]: () => rmSync(directory, { recursive: true, force: true }) };
}

test("smoke unpacks and verifies the checked-in kernel pair when its inputs match", { skip: spawnSync("sha256sum", ["--version"]).error && "needs sha256sum" }, () => {
  using checkout = kernelCheckout(true);
  const result = bash(jobScript([kernel]), { cwd: checkout.directory, env: checkout.env });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(checkout.directory, "build/unkernel.wasm"), "utf8"), "kernel unkernel.wasm");
});

test("smoke fails and says a kernel build is needed when the kernel inputs changed", { skip: spawnSync("sha256sum", ["--version"]).error && "needs sha256sum" }, () => {
  using checkout = kernelCheckout(false);
  const result = bash(jobScript([kernel, ["echo", "never runs"]]), { cwd: checkout.directory, env: checkout.env });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /A kernel build is needed/);
  assert.match(result.stderr, /^failed: restore the checked-in Wasm kernel pair$/m);
  assert.doesNotMatch(result.stdout, /never runs/);
});

test("smoke fails when an unpacked kernel does not match its checksum", { skip: spawnSync("sha256sum", ["--version"]).error && "needs sha256sum" }, () => {
  using checkout = kernelCheckout(true);
  const sums = join(checkout.directory, ".github/kernel/SHA256SUMS");
  writeFileSync(sums, readFileSync(sums, "utf8").replace(/^[0-9a-f]/, digit => digit === "0" ? "1" : "0"));
  const result = bash(jobScript([kernel]), { cwd: checkout.directory, env: checkout.env });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /^failed: restore the checked-in Wasm kernel pair$/m);
});
