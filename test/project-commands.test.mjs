import "./private-home.mjs";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { copyFile, mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createFabric } from "@fabric/cli/sdk";
import { mainModule, version } from "../packages/cli/src/build-dir.ts";
import { checkNative } from "../packages/cli/src/local.ts";
import { startLoopbackFleet } from "../packages/cli/src/loopback-fleet.ts";
import { unixSocketUnavailable } from "../packages/cli/test/support/unix-socket.ts";
import { needsFederationBuild } from "./built-checkout.mjs";

const execute = promisify(execFile);
const size = ["--cpus", "1", "--memory-mib", "256"];
const native = await checkNative();

const gitEnv = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid" };
for (const [name, value] of Object.entries(process.env)) if (!name.startsWith("GIT_")) gitEnv[name] = value;
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

/**
 * A repository and a dirty linked worktree of it under base. On an ARM64 Linux host the host's own Git and its
 * libraries go into the common Git directory, where an ARM64 guest can run them from the read-only mount.
 */
async function linkedWorktree(base) {
  const repo = join(base, "repo"), linked = join(base, "linked");
  await mkdir(repo);
  git(repo, "init", "-q", "-b", "main");
  await writeFile(join(repo, "input"), "hello\n");
  git(repo, "add", "input");
  git(repo, "commit", "-qm", "first");
  git(repo, "worktree", "add", "-qb", "feature", linked);
  await writeFile(join(linked, "input"), "changed\n");
  await writeFile(join(linked, "untracked"), "new\n");
  let tools = false;
  if (process.platform === "linux" && process.arch === "arm64") {
    try {
      const binary = await realpath(execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim());
      const libraries = execFileSync("ldd", [binary], { encoding: "utf8" });
      const directory = join(repo, ".git", "fabric-tools");
      await mkdir(directory);
      for (const [, path] of libraries.matchAll(/=> (\/\S+)/g)) await copyFile(path, join(directory, basename(path)));
      const [loader] = /^\s*(\/\S*ld-linux\S*)/m.exec(libraries) ?? [];
      await copyFile(loader.trim(), join(directory, "ld"));
      await copyFile(binary, join(directory, "git"));
      tools = true;
    } catch {}
  }
  return { repo, linked, tools, head: git(linked, "rev-parse", "HEAD"), status: git(linked, "status", "--porcelain") };
}

// Follows the .git file as Git does, then runs the host's Git when the fixture carries it.
const gitProbe = `set -e
g=$(sed -n 's/^gitdir: //p' .git)
cd "$g"
head=$(cat HEAD)
common=$(cd "$(cat commondir)" && pwd)
echo "$head"
cat "$common/\${head#ref: }"
if touch "$common/probe" 2>/dev/null; then echo writable; else echo read-only; fi
cd /workspace
t=$common/fabric-tools
if [ -x "$t/git" ]; then "$t/ld" --library-path "$t" "$t/git" rev-parse HEAD; "$t/ld" --library-path "$t" "$t/git" status --porcelain; fi`;

const gitSeen = ({ head, status, tools }) => `ref: refs/heads/feature\n${head}read-only\n${tools ? head + status : ""}`;

test("project jobs capture receipts, actual files, binary logs and network selection", { skip: needsFederationBuild }, async t => {
  const root = await mkdtemp(join(tmpdir(), "fabric-project-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const project = join(root, "project");
  await mkdir(project);
  await writeFile(join(project, "input"), "hello");
  const cli = (...args) => execute(process.execPath, [mainModule, ...args], {
    cwd: project, env: { ...process.env, FABRIC_HOME: home, FABRIC_NATIVE_IMAGE_DIR: join(root, "empty") }, signal: t.signal,
  });
  const { stdout, stderr } = await cli("run", "--local", ...size, "--env", "SECRET=test-unique", "sh", "-ec",
    "cat input > output; cat /proc/net/dev");
  assert.match(stdout, /lo:/);
  assert.doesNotMatch(stdout, /eth0:/);
  assert.equal(await readFile(join(project, "output"), "utf8"), "hello");
  const [first] = JSON.parse((await cli("ps", "--json")).stdout);
  assert.equal(first.state, "succeeded");
  assert.equal(first.receipt.job, first.id);
  assert.equal(first.resources[0].cpus, 1);
  assert.equal(first.resources[0].execMs, first.receipt.timings.execMs);
  assert.match((await cli("explain", first.id)).stdout, /1 vCPU.*MiB.*ms executing/);
  assert.ok(stderr.includes(first.id));
  assert.doesNotMatch((await cli("inspect", first.id)).stdout, /test-unique/);
  assert.equal((await cli("logs", first.id)).stdout, stdout);
  const plan = await cli("run", "--auto", "--dry-run", "--json", ...size, "--env", "SECRET=test-unique", "sh", "-ec",
    "cat input > output; cat /proc/net/dev");
  assert.equal(JSON.parse(plan.stdout).mode, "local");
  assert.match(JSON.parse(plan.stdout).reason, /No local provider/);
  assert.doesNotMatch(plan.stdout, /test-unique/);
  assert.equal(JSON.parse((await cli("ps", "--json")).stdout).length, 1);
  const direct = await cli("run", "--network", "direct", ...size, "cat", "/proc/net/dev");
  assert.match(direct.stdout, /eth0:/);
  const [networked] = JSON.parse((await cli("ps", "--json")).stdout);
  assert.equal(networked.receipt.network, "direct");
  assert.equal(networked.receipt.backend.kind, "wasm");
  await assert.rejects(cli("run", "--on", "other", "--network", "direct", "true"), /No running Fabric provider/);
  await assert.rejects(cli("run", "--preset", "portable", ...size, "sh", "-c", "exit 7"), { code: 7 });
  assert.equal(JSON.parse((await cli("ps", "--json")).stdout)[0].exitCode, 7);
});

test("a linked worktree's Git directories reach local guests read-only where its .git file names them", { skip: needsFederationBuild }, async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "fabric-worktree-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const fixture = await linkedWorktree(base);
  const common = join(fixture.repo, ".git");
  const cli = (...args) => execute(process.execPath, [mainModule, ...args], {
    cwd: fixture.linked, env: { ...process.env, FABRIC_HOME: join(base, "home") }, signal: t.signal,
  });
  const plan = JSON.parse((await cli("run", "--dry-run", "--json", "--preset", "portable", "--project", ".", "true")).stdout);
  assert.deepEqual(plan.files, [{ source: fixture.linked, at: "/workspace", mode: "rw" }, { source: common, at: common, mode: "ro" }]);
  t.diagnostic(fixture.tools ? "the guest runs the host's Git" : "no ARM64 Linux Git to run in the guest; checking the paths Git reads");
  for (const placement of [["--preset", "portable"], ...(native.available ? [["--local"]] : [])]) {
    const { stdout, stderr } = await cli("run", ...placement, ...size, "--project", ".", "sh", "-ec", gitProbe);
    assert.equal(stdout, gitSeen(fixture));
    assert.ok(stderr.includes(`Git directory ${common} mounted read-only at ${common}`));
  }
  assert.equal(git(fixture.linked, "status", "--porcelain"), fixture.status);
  await assert.rejects(readFile(join(common, "probe")), { code: "ENOENT" });

  await writeFile(join(common, "worktrees", "linked", "commondir"), "/dev\n");
  await assert.rejects(cli("run", "--dry-run", "--project", ".", "true"),
    error => error.code === 2 && /Git directory \/dev overlaps a path the guest reserves\. Use fabric dev/.test(error.stderr));
});

test("opted-in fleet, Span and named commands see only the network they requested", {
  skip: unixSocketUnavailable || needsFederationBuild,
}, async t => {
  await using fleet = await startLoopbackFleet(t.signal, ["--allow-guest-network"]);
  await fleet.join("fleet-2");
  const flags = ["--no-project", ...size, "--network", "direct"];
  const probe = "ls /sys/class/net";
  const optedIn = output => assert.match(output, /^(?!lo$)[a-z][a-z0-9]+$/m);
  const status = JSON.parse((await fleet.run(["status", "--json"])).stdout);
  assert.ok(status.machines.every(machine => machine.directNetworking === true));
  const named = await fleet.run(["run", "--on", "fleet-2", ...flags, "sh", "-ec", probe]);
  optedIn(named.stdout);
  const [job] = JSON.parse((await fleet.run(["ps", "--json"])).stdout);
  assert.equal(job.receipt.network, "direct");
  const distributed = await fleet.run(["run", "--distributed", ...flags, "sh", "-ec",
    `FABRIC_SPAN=local ${probe}; echo split; FABRIC_SPAN=remote /bin/ls /sys/class/net </dev/null`]);
  const parts = distributed.stdout.split("split\n");
  assert.equal(parts.length, 2);
  parts.forEach(optedIn);
  const [span] = JSON.parse((await fleet.run(["ps", "--json"])).stdout);
  assert.equal(span.distribution.successfulRemoteProcesses, 1);
  assert.ok(span.receipt.members.length >= 2);
  assert.ok(span.receipt.members.every(member => member.network === "direct"));
  await using client = createFabric({ home: fleet.home });
  const env = await client.environments.create("online", { network: "direct", on: "fleet-2", cpus: 1, memoryMiB: 256 });
  try {
    const result = await env.exec("sh", ["-ec", probe]);
    assert.equal(result.exitCode, 0, result.stderr.toString());
    optedIn(result.stdout.toString());
    assert.equal((await client.inspect(result.id)).network, "direct");
  } finally {
    await env.stop();
  }
  const isolated = await fleet.run(["run", "--on", "fleet-2", "--no-project", ...size, "sh", "-ec", probe]);
  assert.equal(isolated.stdout.trim(), "lo");
});

test("a linked worktree's Git directories reach fleet guests and span members read-only, then retire", {
  skip: unixSocketUnavailable || needsFederationBuild,
}, async t => {
  await using fleet = await startLoopbackFleet(t.signal);
  await fleet.join("fleet-2");
  const fixture = await linkedWorktree(fleet.directory);
  const common = join(fixture.repo, ".git");
  const run = (...args) => fleet.run(["run", "--project", fixture.linked, ...size, ...args]);
  const named = await run("--on", "fleet-2", "sh", "-ec", gitProbe);
  assert.equal(named.stdout, gitSeen(fixture));
  const [job] = JSON.parse((await fleet.run(["ps", "--json"])).stdout);
  assert.equal(job.receipt.provider.name, "fleet-2");
  // The guest ran on a copy holding the linked worktree's .git file, and reached Git through the same mounts.
  assert.deepEqual(job.receipt.mounts.map(mount => [mount.at, mount.mode]).sort(), [["/fabric-project", "ro"], [common, "ro"]].sort());
  await assert.rejects(fleet.run(["unshare", `project-${job.id}-git0`]), /No export/);

  // A relative .git file names the same place in every guest, whatever the host path. A span member that runs a
  // placed process reads the Git directory too.
  await writeFile(join(fixture.linked, ".git"), "gitdir: ../repo/.git/worktrees/linked\n");
  const span = await run("--distributed", "sh", "-ec",
    'FABRIC_SPAN=local cat /repo/.git/worktrees/linked/HEAD; FABRIC_SPAN=remote /bin/cat /repo/.git/refs/heads/feature </dev/null');
  assert.equal(span.stdout, "ref: refs/heads/feature\n" + fixture.head);
  const [distributed] = JSON.parse((await fleet.run(["ps", "--json"])).stdout);
  assert.equal(distributed.state, "succeeded");
  assert.equal(distributed.distribution.successfulRemoteProcesses, 1);
  await assert.rejects(fleet.run(["unshare", `project-${distributed.id}-git0`]), /No export/);
  await assert.rejects(readFile(join(common, "probe")), { code: "ENOENT" });
});

test("a single fleet guest runs on a copy of the project and hands back only declared outputs", { skip: unixSocketUnavailable || needsFederationBuild }, async t => {
  await using fleet = await startLoopbackFleet(t.signal);
  await fleet.join("fleet-2");
  const project = join(fleet.directory, "project");
  await mkdir(join(project, "node_modules"), { recursive: true });
  await writeFile(join(project, "input"), "hello");
  await writeFile(join(project, "node_modules", "host"), "built for the submitting host");
  const run = (...args) => fleet.run(["run", "--project", project, "--on", "fleet-2", ...size, ...args]);
  const last = async () => JSON.parse((await fleet.run(["ps", "--json"])).stdout)[0];
  const withdrawn = id => assert.rejects(fleet.run(["unshare", "project-" + id]), /No export/);

  const copied = await run("sh", "-ec", "pwd; cat input; test ! -e node_modules; echo changed > input; echo new > created");
  assert.equal(copied.stdout, "/workspace\nhello");
  assert.match(copied.stderr, /copied to \/workspace on the guest's disk; writes stay in the guest/);
  assert.match(copied.stderr, /copied 1 files, 5 bytes in \d+ ms, sha256 [0-9a-f]{64}/);
  assert.equal(await readFile(join(project, "input"), "utf8"), "hello");
  await assert.rejects(readFile(join(project, "created")), { code: "ENOENT" });
  const job = await last();
  assert.deepEqual(job.receipt.mounts.map(mount => [mount.at, mount.mode]), [["/fabric-project", "ro"]]);
  assert.equal(job.verification.frozen.files, 1);
  await withdrawn(job.id);

  const published = await run("--output", "out/result.txt", "sh", "-ec", "mkdir out; tr a-z A-Z < input > out/result.txt; exit 0");
  const directory = /published 1 outputs to (\S+)/.exec(published.stderr)?.[1];
  assert.ok(directory, published.stderr);
  assert.equal(await readFile(join(directory, "files", "out", "result.txt"), "utf8"), "HELLO");
  const manifest = JSON.parse(await readFile(join(directory, "manifest.json"), "utf8"));
  assert.deepEqual(manifest.outputs.map(output => output.path), ["out/result.txt"]);
  assert.equal(manifest.input.digest, (await last()).verification.frozen.digest);
  await assert.rejects(readFile(join(project, "out", "result.txt")), { code: "ENOENT" });
  await withdrawn((await last()).id);

  await assert.rejects(run("--output", "missing.txt", "true"), /declared outputs were not published: missing\.txt is missing/);
  const incomplete = await last();
  assert.equal(incomplete.state, "failed");
  assert.equal(incomplete.verification.status, "incomplete");
  await assert.rejects(run("--output", "out.txt", "sh", "-c", "echo partial > out.txt; exit 4"), { code: 4 });

  await run("--live", "sh", "-ec", "echo kept > kept");
  assert.equal(await readFile(join(project, "kept"), "utf8"), "kept\n");
  assert.deepEqual(await readdir(join(fleet.home, "staging", "project-copy")), []);
});

test("project exports reach the requested provider and span, then retire", { skip: unixSocketUnavailable || needsFederationBuild }, async t => {
  await using fleet = await startLoopbackFleet(t.signal);
  await fleet.join("fleet-2");
  const project = join(fleet.directory, "project");
  await mkdir(project);
  await writeFile(join(project, "input"), "hello");
  const status = JSON.parse((await fleet.run(["status", "--json"])).stdout);
  assert.deepEqual(status.machines.map(m => m.name), ["fleet-1", "fleet-2"]);
  assert.ok(status.machines.every(m => m.backends.includes("wasm")));
  assert.ok(status.machines.every(m => m.version === version), "status shows each provider's running version");
  // Both loopback providers share this host, so the text status folds them into one row led by the larger offer.
  const text = (await fleet.run(["status"])).stdout;
  assert.match(text, new RegExp(`^fleet-[12] .* · Fabric ${version.replaceAll(".", "\\.")}`, "m"));
  assert.match(text, /Same machine, counted once · also enrolled as fleet-[12]$/m);
  assert.doesNotMatch(JSON.stringify(status), /access|token|invite/);
  const run = (...args) => fleet.run(["run", "--project", project, ...size, ...args]);
  await assert.rejects(run("--on", "fleet-2", "--network", "direct", "touch", "unexpected"), /--allow-guest-network/);
  await assert.rejects(run("--on", "missing", "touch", "unexpected"), /No ready provider named missing/);
  await assert.rejects(readFile(join(project, "unexpected")), { code: "ENOENT" });
  const automatic = () => run("--auto", "sh", "-ec", "echo invocation >> count; FABRIC_SPAN=remote /bin/cat input </dev/null");
  assert.equal((await automatic()).stdout, "hello");
  const [baseline] = JSON.parse((await fleet.run(["ps", "--json"])).stdout);
  assert.equal(baseline.mode, "local");
  assert.match((await fleet.run(["explain", baseline.id])).stdout, /local baseline/);
  assert.equal((await automatic()).stdout, "hello");
  const [trial] = JSON.parse((await fleet.run(["ps", "--json"])).stdout);
  assert.equal(trial.mode, "span");
  assert.equal("remoteProcesses" in trial, false);
  assert.equal(trial.resources.length, 2);
  assert.ok(trial.resources.every(host => host.processes >= 1));
  assert.ok(trial.distribution.remoteProcesses > 0);
  const explanation = (await fleet.run(["explain", trial.id])).stdout;
  assert.match(explanation, /local result/);
  assert.match(explanation, /2 of 2 providers.*2 online vCPUs/);
  assert.match(explanation, /1 on origin.*1 remote/);
  assert.match(explanation, /Direct output: 5 bytes/);
  assert.match(explanation, new RegExp(`Local median: ${baseline.finished - baseline.started} ms`));
  assert.equal(trial.distribution.directOutputBytes, Buffer.byteLength("hello"));
  assert.equal(trial.distribution.successfulRemoteProcesses, 1);
  assert.equal(trial.distribution.localMedianMs, baseline.finished - baseline.started);
  assert.equal(await readFile(join(project, "count"), "utf8"), "invocation\ninvocation\n");
  const example = await run("--distributed", "sh", "-ec", "pwd; FABRIC_SPAN=remote /bin/ls -a </dev/null");
  assert.match(example.stdout, /^\/workspace\n/);
  assert.match(example.stdout, /^input$/m);
  const [listing] = JSON.parse((await fleet.run(["ps", "--json"])).stdout);
  assert.ok(listing.distribution.remoteProcesses > 0);
  const named = await run("--on", "fleet-2", "cat", "input");
  assert.equal(named.stdout, "hello");
  const [job] = JSON.parse((await fleet.run(["ps", "--json"])).stdout);
  assert.equal(job.receipt.provider.name, "fleet-2");
  const withdrawn = id => assert.rejects(fleet.run(["unshare", "project-" + id]), /No export/);
  await withdrawn(job.id);
  const span = await run("--distributed", "sh", "-ec", "FABRIC_SPAN=remote /bin/cat input </dev/null");
  assert.equal(span.stdout, "hello");
  const [distributed] = JSON.parse((await fleet.run(["ps", "--json"])).stdout);
  assert.equal(distributed.receipt.members.length, 2);
  assert.ok(distributed.distribution.remoteProcesses > 0);
  assert.equal(distributed.state, "succeeded");
  await withdrawn(distributed.id);
  await assert.rejects(run("--on", "fleet-2", "sh", "-c", "exit 13"), { code: 13 });
  const [failure] = JSON.parse((await fleet.run(["ps", "--json"])).stdout);
  assert.equal(failure.state, "failed");
  const detail = (await fleet.run(["explain", failure.id])).stdout;
  assert.match(detail, /Network: isolated \(no outbound connections\)/);
  assert.match(detail, /sh on .*Job exit 13\. Check fabric logs/s);
  await withdrawn(failure.id);
  const running = run("--on", "fleet-2", "sh", "-ec", "echo ready; sleep 90");
  const finished = assert.rejects(running);
  const [output] = await new Promise((resolve, reject) => {
    running.child.stdout.once("data", data => resolve([data]));
    running.then(() => reject(new Error("command ended before cancellation")), reject);
  });
  assert.match(output.toString(), /ready/);
  const [live] = JSON.parse((await fleet.run(["top", "--json"])).stdout);
  assert.equal(live.placement, "fleet-2");
  assert.match((await fleet.run(["explain", live.id])).stdout, /Network: isolated/);
  await fleet.run(["cancel", live.id]);
  await finished;
  assert.equal(JSON.parse((await fleet.run(["inspect", live.id])).stdout).state, "cancelled");
  await withdrawn(live.id);
  assert.equal(await readFile(join(project, "input"), "utf8"), "hello");

  // Abrupt submitter death cannot run normal disposal. Only its own scratch becomes reclaimable.
  const staging = await realpath(join(fleet.home, "staging", "span"));
  const clean = async (...args) => JSON.parse((await fleet.run(["clean", "--json", ...args])).stdout).scratch;
  const pending = run("--distributed", "sh", "-ec", "echo saved > durable; echo scratch > /tmp/session; echo ready; exec sleep 9999");
  const ended = assert.rejects(pending, { signal: "SIGKILL" });
  let path;
  try {
    await new Promise((resolve, reject) => {
      pending.child.stdout.once("data", resolve);
      pending.then(() => reject(new Error("command ended before interruption")), reject);
    });
    const entries = await readdir(staging);
    assert.equal(entries.length, 1);
    path = join(staging, entries[0]);
    assert.deepEqual(await clean(), []);
    assert.deepEqual(await readdir(staging), entries);
  } finally {
    pending.child.kill("SIGKILL");
    await ended;
  }
  assert.deepEqual(await clean("--dry-run"), [{ path, action: "would remove" }]);
  assert.equal((await readdir(staging)).length, 1);
  assert.deepEqual(await clean(), [{ path, action: "removed" }]);
  assert.deepEqual(await readdir(staging), []);
  assert.equal(await readFile(join(project, "durable"), "utf8"), "saved\n");
});
