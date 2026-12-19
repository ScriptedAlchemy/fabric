import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { mainModule } from "../src/build-dir.ts";
import { createFabric } from "../src/sdk.ts";
import { compare, parseExpectation, preflight, sourceIdentity } from "../src/check-inputs.ts";
import { parseCheck, workspaceCommand } from "../src/environment-check.ts";

const env = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid" };
for (const [name, value] of Object.entries(process.env)) if (!name.startsWith("GIT_")) env[name] = value;
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const sha = text => createHash("sha256").update(text).digest("hex");

async function workspace(t) {
  const project = await realpath(await mkdtemp(join(tmpdir(), "fabric-check-inputs-")));
  t.after(() => rm(project, { recursive: true, force: true }));
  for (const root of ["api", "web"]) {
    const dir = join(project, root);
    await mkdir(dir);
    git(dir, "init", "-q", "-b", "main");
    await writeFile(join(dir, ".gitignore"), "node_modules/\n");
    await writeFile(join(dir, "source.txt"), "v1\n");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "first");
    git(dir, "branch", "compare");
  }
  return project;
}

test("a missing comparison ref leaves an incomplete job without a guest exit", async t => {
  const root = await workspace(t);
  const home = join(root, "home");
  await using client = createFabric({ home, project: join(root, "api") });
  const environment = await client.environments.create("work", { live: ".", on: "unused" });
  const result = await environment.check("true", [], { base: "missing" });
  assert.equal(result.exitCode, 2);
  assert.ok(result.id);
  const job = await client.inspect(result.id);
  assert.equal(job.state, "refused");
  assert.equal(job.verification.status, "incomplete");
  assert.match(job.problem, /no commit missing/);
  assert.equal(job.exitCode, undefined);
  assert.equal(job.receipt, undefined);
  const explain = execFileSync(process.execPath, [mainModule, "explain", result.id], { env: { ...env, FABRIC_HOME: home }, encoding: "utf8" });
  assert.match(explain, /Check inputs: incomplete/);
});

test("a moved base, a staged change and a working tree edit each make a check stale; ignored trees do not", async t => {
  const project = await workspace(t);
  const read = () => sourceIdentity(project, ["api", "web"], "compare", []);
  const before = await read();
  assert.equal(before.roots[0].base, git(join(project, "api"), "rev-parse", "compare"));
  assert.equal(compare(before, await read()).status, "verified");

  await mkdir(join(project, "web", "node_modules"));
  await writeFile(join(project, "web", "node_modules", "dep.js"), "ignored\n");
  assert.equal(compare(before, await read()).status, "verified");

  git(join(project, "api"), "commit", "--allow-empty", "-qm", "second");
  git(join(project, "api"), "branch", "-f", "compare", "HEAD");
  const moved = compare(before, await read());
  assert.equal(moved.status, "stale");
  assert.ok(moved.problems.some(line => line.startsWith("api base moved")), moved.problems.join("; "));
  assert.ok(moved.problems.some(line => line.startsWith("api HEAD moved")), moved.problems.join("; "));

  const web = await read();
  await writeFile(join(project, "web", "untracked.txt"), "new\n");
  assert.deepEqual(compare(web, await read()).problems, ["web working tree changed"]);
  const added = await read();
  git(join(project, "web"), "add", "untracked.txt");
  assert.deepEqual(compare(added, await read()).problems, ["web index changed"]);
  const staged = await read();
  await chmod(join(project, "web", "source.txt"), 0o755);
  assert.deepEqual(compare(staged, await read()).problems, ["web working tree changed"]);

  assert.equal(compare(before, new Error("gone")).status, "incomplete");
});

test("an unborn root records its branch, refuses a base, and an absent root or missing base is refused", async t => {
  const project = await workspace(t);
  await mkdir(join(project, "fresh"));
  git(join(project, "fresh"), "init", "-q", "-b", "start");
  const identity = await sourceIdentity(project, ["api", "fresh"], undefined, []);
  assert.equal(identity.roots[1].head, "unborn refs/heads/start");
  await assert.rejects(sourceIdentity(project, ["fresh"], "compare", []), /Cannot resolve HEAD in fresh/);
  await assert.rejects(sourceIdentity(project, ["gone"], undefined, []), /Missing Git directory in gone/);
  await assert.rejects(sourceIdentity(project, ["api"], "missing", []), /api has no commit missing/);
});

test("host reads run no hooks, filters or fsmonitor from the workspace's Git config", async t => {
  const project = await workspace(t);
  const api = join(project, "api"), marker = join(project, "ran");
  const program = join(project, "program.sh");
  await writeFile(program, `#!/bin/sh\ntouch ${marker}\ncat\n`, { mode: 0o755 });
  git(api, "config", "core.fsmonitor", program);
  git(api, "config", "filter.evil.clean", program);
  git(api, "config", "core.hooksPath", project);
  await writeFile(join(api, ".gitattributes"), "* filter=evil\n");
  await writeFile(join(api, "source.txt"), "edited\n");
  await sourceIdentity(project, ["api"], "compare", []);
  assert.equal(spawnSync("test", ["-e", marker]).status, 1);
});

test("--expect verifies declared artifacts and refuses paths outside the workspace", async t => {
  const project = await workspace(t);
  await writeFile(join(project, "api", "out.bin"), "v1 build\n");
  const good = parseExpectation(`api/out.bin=${sha("v1 build\n").toUpperCase()}`);
  assert.equal(good.sha256, sha("v1 build\n"));
  const before = await sourceIdentity(project, [], undefined, [good, { path: "api/none", sha256: sha("") }]);
  assert.deepEqual(preflight(before)?.problems, ["api/none is missing before the check"]);
  const fresh = await sourceIdentity(project, [], undefined, [good]);
  assert.equal(preflight(fresh), undefined);
  await writeFile(join(project, "api", "out.bin"), "v2 build\n");
  const stale = compare(fresh, await sourceIdentity(project, [], undefined, [good]));
  assert.deepEqual(stale.problems, [`api/out.bin is stale after the check: sha256 ${sha("v2 build\n")}, expected ${sha("v1 build\n")}`]);

  for (const bad of ["/etc/passwd=" + sha(""), "../x=" + sha(""), "a//b=" + sha(""), "a=xyz", "=" + sha("")]) {
    assert.throws(() => parseExpectation(bad), /--expect/);
  }
  execFileSync("mkfifo", [join(project, "pipe")]);
  await assert.rejects(sourceIdentity(project, [], undefined, [{ path: "pipe", sha256: sha("") }]), /regular/);
  await symlink("/etc", join(project, "escape"));
  await assert.rejects(sourceIdentity(project, [], undefined, [{ path: "escape/hosts", sha256: sha("") }]), /symlink/);
});

test("the guest refuses a root whose HEAD or base moved after the host read it", async t => {
  const project = await workspace(t);
  const api = join(project, "api");
  const record = { source: { kind: "git", roots: ["."] } };
  const identity = await sourceIdentity(api, ["."], "compare", []);
  const run = () => {
    const [file, ...args] = workspaceCommand(record, ["echo", "ran"], "compare", identity);
    return spawnSync(file, args, { cwd: api, env, encoding: "utf8" });
  };
  assert.equal(run().stdout, "ran\n");
  git(api, "commit", "--allow-empty", "-qm", "second");
  git(api, "branch", "-f", "compare", "HEAD");
  const moved = run();
  assert.equal(moved.status, 2);
  assert.match(moved.stderr, /HEAD is [0-9a-f]+, expected/);
  assert.equal(moved.stdout, "");
});

test("--requires conflicts with --on, refuses Wasm and accepts provider selectors", () => {
  assert.throws(() => parseCheck(["red", "--on", "gx", "--requires", "arm", "--", "true"]), /--on or --requires/);
  assert.throws(() => parseCheck(["red", "--requires", "wasm", "--", "true"]), /native VM/);
  assert.throws(() => parseCheck(["red", "--requires", "cuda", "--", "true"]), /host workspace/);
  const parsed = parseCheck(["red", "--requires", "x64,host=linux", "--expect", `a=${sha("")}`, "--expect", `b/c=${sha("")}`, "--", "true"]);
  assert.equal(parsed.needs.architecture, "amd64");
  assert.equal(parsed.needs.platform, "linux");
  assert.deepEqual(parsed.expect.map(item => item.path), ["a", "b/c"]);
});

test("a Git path with invalid bytes cannot be mistaken for an absent file", async t => {
  const project = await workspace(t);
  const cwd = join(project, "api");
  const blob = git(cwd, "rev-parse", "HEAD:source.txt");
  const input = Buffer.concat([Buffer.from(`100644 ${blob}\tname`), Buffer.of(255, 0)]);
  execFileSync("git", ["update-index", "-z", "--index-info"], { cwd, env, input });
  await assert.rejects(sourceIdentity(project, ["api"], undefined, []), /UTF-8/);
});
