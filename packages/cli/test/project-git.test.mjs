import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkProjectGitPlacement, projectGitDirectories, projectGitEnv } from "../src/project-git.ts";

const env = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid" };
for (const [name, value] of Object.entries(process.env)) if (!name.startsWith("GIT_")) env[name] = value;
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

async function worktree(t) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "fpg-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const repo = join(base, "repo"), linked = join(base, "linked");
  await mkdir(repo);
  git(repo, "init", "-q", "-b", "main");
  await writeFile(join(repo, "input"), "hello\n");
  git(repo, "add", "input");
  git(repo, "commit", "-qm", "first");
  git(repo, "worktree", "add", "-qb", "feature", linked);
  return { base, repo, linked };
}

test("a linked worktree mounts its common Git directory where its .git file names it", async t => {
  const { repo, linked } = await worktree(t);
  assert.equal(await projectGitDirectories(repo), undefined);
  // Git writes the real path of the worktree's Git directory, which lies inside the common directory.
  assert.deepEqual(await projectGitDirectories(linked), [{ host: join(repo, ".git"), guest: join(repo, ".git") }]);
});

test("a relative .git file resolves from /workspace, as Git in the guest resolves it", async t => {
  const { repo, linked } = await worktree(t);
  await writeFile(join(linked, ".git"), "gitdir: ../repo/.git/worktrees/linked\n");
  assert.equal(git(linked, "rev-parse", "--abbrev-ref", "HEAD").trim(), "feature");
  assert.deepEqual(await projectGitDirectories(linked), [{ host: join(repo, ".git"), guest: "/repo/.git" }]);
});

test("a worktree Git directory outside its common directory mounts both", async t => {
  const { base, repo, linked } = await worktree(t);
  const moved = join(base, "elsewhere");
  execFileSync("mv", [join(repo, ".git", "worktrees", "linked"), moved]);
  await writeFile(join(moved, "commondir"), join(repo, ".git") + "\n");
  await writeFile(join(linked, ".git"), `gitdir: ${moved}\n`);
  assert.equal(git(linked, "rev-parse", "--abbrev-ref", "HEAD").trim(), "feature");
  assert.deepEqual(await projectGitDirectories(linked), [
    { host: moved, guest: moved },
    { host: join(repo, ".git"), guest: join(repo, ".git") },
  ]);
});

test("a submodule's .git file changes nothing, because its core.worktree names a host path", async t => {
  const { base, repo } = await worktree(t);
  const sub = join(base, "sub");
  await mkdir(join(repo, ".git", "modules", "sub"), { recursive: true });
  await mkdir(sub);
  await writeFile(join(sub, ".git"), `gitdir: ${join(repo, ".git", "modules", "sub")}\n`);
  assert.equal(await projectGitDirectories(sub), undefined);
});

test("Git directories that a guest cannot mount are refused with the fabric dev alternative", async t => {
  const { base, repo, linked } = await worktree(t);
  const gitdir = join(repo, ".git", "worktrees", "linked");
  await writeFile(join(gitdir, "commondir"), "/dev\n");
  await assert.rejects(projectGitDirectories(linked), /Git directory \/dev overlaps a path the guest reserves\. Use fabric dev/);
  await writeFile(join(gitdir, "commondir"), "../..\n");
  await writeFile(join(linked, ".git"), `gitdir: ${join(base, "missing")}\n`);
  await assert.rejects(projectGitDirectories(linked), /cannot be read\. Use fabric dev/);
  await writeFile(join(linked, ".git"), "not a gitfile\n");
  await assert.rejects(projectGitDirectories(linked), /does not name a Git directory/);
  await writeFile(join(linked, ".git"), `gitdir: ${linked}/inner\n`);
  await mkdir(join(linked, "inner"));
  await writeFile(join(linked, "inner", "commondir"), gitdir + "\n");
  await assert.rejects(projectGitDirectories(linked), /overlaps the project/);

  const common = [{ host: "/data/repo/.git", guest: "/tmp/repo/.git" }];
  checkProjectGitPlacement(linked, common, ["/workspace"], false);
  assert.throws(() => checkProjectGitPlacement(linked, common, ["/workspace"], true), /under \/tmp, which a span shares.*fabric dev/);
  assert.throws(() => checkProjectGitPlacement(linked, common, ["/workspace", "/tmp"], false), /overlaps the mount at \/tmp/);
  assert.throws(() => checkProjectGitPlacement(linked, [{ host: "/root/r/.git", guest: "/root/r/.git" }], [], true), /under \/root/);
});

test("guest Git trusts only the project and its Git directories, after the caller's own settings", () => {
  const directories = [{ host: "/h/repo/.git", guest: "/repo/.git" }];
  assert.deepEqual(projectGitEnv(directories), {
    GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: "/workspace",
    GIT_CONFIG_KEY_1: "safe.directory", GIT_CONFIG_VALUE_1: "/repo/.git",
  });
  assert.deepEqual(projectGitEnv([], { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.pager", GIT_CONFIG_VALUE_0: "cat", A: "b" }), {
    A: "b", GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "core.pager", GIT_CONFIG_VALUE_0: "cat",
    GIT_CONFIG_KEY_1: "safe.directory", GIT_CONFIG_VALUE_1: "/workspace",
  });
  assert.deepEqual(projectGitEnv(directories, { GIT_CONFIG_COUNT: "many" }), { GIT_CONFIG_COUNT: "many" });
});
