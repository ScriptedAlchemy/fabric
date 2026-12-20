import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { importGitWorkspace } from "../src/git-workspace.ts";

const env = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_OPTIONAL_LOCKS: "0",
  GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid" };
for (const [name, value] of Object.entries(process.env)) if (!name.startsWith("GIT_")) env[name] = value;
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

const temporary = async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "fgw-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
};

async function repository(path) {
  await mkdir(path, { recursive: true });
  git(path, "init", "-q", "-b", "main");
  return path;
}

/** Every file below a directory with its size, mode and modification time, to show an import wrote nothing there. */
async function inventory(directory) {
  const found = [];
  for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
    const info = await lstat(join(entry.parentPath, entry.name), { bigint: true });
    found.push(`${join(entry.parentPath, entry.name)} ${info.mode} ${info.size} ${info.mtimeNs}`);
  }
  return found.sort();
}

/** What a developer sees in a working tree: its branch, its staged and unstaged changes, and its untracked files. */
const view = path => ({
  status: git(path, "status", "--porcelain=v2", "--branch", "--untracked-files=all"),
  staged: git(path, "diff", "--cached", "--binary", "-M"),
  unstaged: git(path, "diff", "--binary"),
});

/** A linked working tree on an unpublished branch with every kind of local change, and a hook and credentials to leave behind. */
async function feature(base) {
  const upstream = await repository(join(base, "upstream"));
  for (const name of ["a.txt", "gone.txt", "lost.txt", "old.txt", "mode.txt", "swap.txt"]) await writeFile(join(upstream, name), name + " at base\n".repeat(20));
  await writeFile(join(upstream, "run.sh"), "#!/bin/sh\n", { mode: 0o755 });
  await symlink("a.txt", join(upstream, "link"));
  await mkdir(join(upstream, "pkg"));
  await writeFile(join(upstream, "pkg", "inner.txt"), "tracked\n");
  await writeFile(join(upstream, ".gitignore"), ".env\nnode_modules/\n");
  await writeFile(join(upstream, ".npmrc"), "save-exact=true\n");
  git(upstream, "add", ".");
  git(upstream, "commit", "-q", "-m", "published base");
  git(upstream, "tag", "v1");

  const main = join(base, "main");
  git(base, "clone", "-q", upstream, main);
  git(main, "config", "credential.helper", "store --file=/tmp/secret-credentials");
  git(main, "config", "http.extraheader", "Authorization: Bearer secret-token");
  git(main, "checkout", "-q", "-b", "unrelated");
  await writeFile(join(main, "unrelated.txt"), "history no workspace asked for\n");
  git(main, "add", ".");
  git(main, "commit", "-q", "-m", "unrelated");
  git(main, "tag", "v2");
  const unrelated = git(main, "rev-parse", "HEAD").trim();
  git(main, "checkout", "-q", "main");

  const tree = join(base, "trees", "feature");
  git(main, "worktree", "add", "-q", "-b", "feature", tree);
  await writeFile(join(tree, "unpublished.txt"), "only in the linked tree\n");
  git(tree, "add", "unpublished.txt");
  git(tree, "commit", "-q", "--no-verify", "-m", "unpublished parent");
  git(tree, "branch", "-q", "--set-upstream-to=origin/main");

  await writeFile(join(tree, "a.txt"), "staged\n");
  git(tree, "add", "a.txt");
  await writeFile(join(tree, "a.txt"), "staged\nthen edited\n");
  git(tree, "rm", "-q", "gone.txt");
  await unlink(join(tree, "lost.txt"));
  git(tree, "mv", "old.txt", "new.txt");
  await chmod(join(tree, "mode.txt"), 0o755);
  git(tree, "add", "mode.txt");
  await chmod(join(tree, "run.sh"), 0o644);
  await writeFile(join(tree, "staged-new.bin"), Buffer.from([0, 1, 2, 255, 254]));
  git(tree, "add", "staged-new.bin");
  await mkdir(join(tree, "notes"));
  await writeFile(join(tree, "notes", "todo.txt"), "untracked\n");
  await writeFile(join(tree, "tool.sh"), "#!/bin/sh\n", { mode: 0o755 });
  await symlink("notes/todo.txt", join(tree, "todo-link"));
  await writeFile(join(tree, ".env"), "TOKEN=ignored-canary\n");
  await mkdir(join(tree, "node_modules", "pkg"), { recursive: true });
  await writeFile(join(tree, "node_modules", "pkg", "index.js"), "ignored-canary\n");
  const outside = join(base, "outside");
  await mkdir(outside);
  await writeFile(join(outside, "inner.txt"), "outside-canary\n");
  await rm(join(tree, "pkg"), { recursive: true });
  await symlink(outside, join(tree, "pkg"));
  await unlink(join(tree, "swap.txt"));
  await symlink(outside, join(tree, "swap.txt"));

  const marker = join(base, "hook-ran");
  for (const hook of ["post-checkout", "pre-commit", "reference-transaction", "post-index-change", "pre-auto-gc"]) {
    await writeFile(join(main, ".git", "hooks", hook), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
  }
  return { upstream, main, tree, marker, outside, unrelated };
}

/** A dirty linked working tree of an unrelated repository, detached at a commit no branch reaches. */
async function sibling(base) {
  const main = await repository(join(base, "other"));
  await writeFile(join(main, "lib.txt"), "one\n");
  git(main, "add", ".");
  git(main, "commit", "-q", "-m", "other base");
  git(main, "tag", "-a", "-m", "annotated", "v1");
  const tree = join(base, "trees", "sibling");
  git(main, "worktree", "add", "-q", "--detach", tree);
  await writeFile(join(tree, "lib.txt"), "two\n");
  git(tree, "commit", "-q", "-am", "detached work");
  await writeFile(join(tree, "lib.txt"), "three\n");
  await writeFile(join(tree, "scratch.txt"), "untracked\n");
  return { main, tree, head: git(tree, "rev-parse", "HEAD").trim() };
}

async function text(directory) {
  let all = "";
  for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) all += await readFile(join(entry.parentPath, entry.name), "latin1");
  }
  return all;
}

test("two linked working trees of different repositories become self-contained repositories", async t => {
  const base = await temporary(t);
  const first = await feature(base);
  const second = await sibling(base);
  const expected = { feature: view(first.tree), sibling: view(second.tree) };
  const before = await inventory(base);

  const destination = join(base, "stage", "workspace");
  await mkdir(join(base, "stage"));
  await importGitWorkspace([first.tree, second.tree], destination, t.signal, "v1");

  assert.deepEqual((await inventory(base)).filter(line => !line.startsWith(join(base, "stage"))), before);
  await assert.rejects(lstat(first.marker), { code: "ENOENT" });

  for (const gone of ["upstream", "main", "other", "trees"]) await rm(join(base, gone), { recursive: true });
  const copy = join(destination, "feature"), other = join(destination, "sibling");
  assert.deepEqual(await readdir(destination), ["feature", "sibling"]);

  assert.deepEqual(view(copy), expected.feature);
  assert.deepEqual(view(other), expected.sibling);
  assert.equal(git(copy, "symbolic-ref", "HEAD").trim(), "refs/heads/feature");
  assert.equal(git(copy, "log", "--format=%s", "origin/main..HEAD").trim(), "unpublished parent");
  assert.equal(git(copy, "log", "--format=%s", "v1").trim(), "published base");
  assert.equal(git(copy, "rev-parse", "--abbrev-ref", "@{upstream}").trim(), "origin/main");
  const refs = path => git(path, "for-each-ref", "--format=%(refname) %(objecttype)").trim().split("\n");
  assert.deepEqual(refs(copy), ["refs/heads/feature commit", "refs/remotes/origin/main commit", "refs/tags/v1 commit"]);
  assert.deepEqual(refs(other), ["refs/tags/v1 tag"]);
  assert.throws(() => git(copy, "cat-file", "-e", first.unrelated));
  assert.equal(git(other, "rev-parse", "HEAD").trim(), second.head);
  assert.throws(() => git(other, "symbolic-ref", "-q", "HEAD"));
  assert.equal(git(other, "show", "HEAD:lib.txt"), "two\n");
  for (const path of [copy, other]) git(path, "fsck", "--full", "--strict", "--no-dangling");

  assert.equal(await readFile(join(copy, "a.txt"), "utf8"), "staged\nthen edited\n");
  assert.equal(git(copy, "show", ":a.txt"), "staged\n");
  assert.equal((await lstat(join(copy, "tool.sh"))).mode & 0o777, 0o755);
  assert.equal((await lstat(join(copy, "mode.txt"))).mode & 0o111, 0o111);
  assert.equal((await lstat(join(copy, "run.sh"))).mode & 0o111, 0);
  assert.equal(await readlink(join(copy, "link")), "a.txt");
  assert.equal(await readlink(join(copy, "todo-link")), "notes/todo.txt");
  assert.equal(await readlink(join(copy, "pkg")), first.outside);
  assert.equal(await readlink(join(copy, "swap.txt")), first.outside);
  assert.equal(await readFile(join(copy, ".npmrc"), "utf8"), "save-exact=true\n");
  assert.equal(await readFile(join(other, "scratch.txt"), "utf8"), "untracked\n");
  for (const absent of [".env", "node_modules", "gone.txt", "lost.txt", "old.txt"]) {
    await assert.rejects(lstat(join(copy, absent)), { code: "ENOENT" }, absent);
  }

  for (const path of [copy, other]) {
    assert.ok((await lstat(join(path, ".git"))).isDirectory());
    for (const absent of ["hooks", "objects/info/alternates", "FETCH_HEAD"]) await assert.rejects(lstat(join(path, ".git", absent)), { code: "ENOENT" }, absent);
    assert.equal(git(path, "remote").trim(), "");
    const administration = await text(join(path, ".git"));
    for (const leak of ["secret", "ignored-canary", "outside-canary", first.main, second.main, join(base, "trees"), first.upstream]) {
      assert.ok(!administration.includes(leak), leak);
    }
  }

  await writeFile(join(copy, "after.txt"), "new work\n");
  git(copy, "add", "after.txt");
  git(copy, "commit", "-q", "-m", "work continues");
  assert.equal(git(copy, "log", "--format=%s", "-3").trim(), "work continues\nunpublished parent\npublished base");
});

test("one working tree becomes the destination itself, including a branch with no commit", async t => {
  const base = await temporary(t);
  const source = await repository(join(base, "fresh"));
  await writeFile(join(source, "staged.txt"), "staged\n");
  await writeFile(join(source, "empty.txt"), "");
  git(source, "add", "staged.txt", "empty.txt");
  await writeFile(join(source, "loose.txt"), "untracked\n");
  const expected = view(source);
  const destination = join(base, "workspace");
  await importGitWorkspace([source], destination, t.signal);
  await rm(source, { recursive: true });
  assert.deepEqual(view(destination), expected);
  assert.equal(git(destination, "show", ":staged.txt"), "staged\n");
});

test("imports a committed branch without an upstream or with a pruned tracking ref", async t => {
  const base = await temporary(t);
  const source = await repository(join(base, "source"));
  git(source, "commit", "--allow-empty", "-qm", "local");
  const head = git(source, "rev-parse", "HEAD");
  for (const mode of ["local", "pruned"]) {
    if (mode === "pruned") {
      git(source, "remote", "add", "origin", join(base, "missing"));
      git(source, "config", "branch.main.remote", "origin");
      git(source, "config", "branch.main.merge", "refs/heads/main");
    }
    const copy = join(base, mode);
    await importGitWorkspace([source], copy, t.signal);
    assert.equal(git(copy, "rev-parse", "HEAD"), head);
    assert.equal(git(copy, "symbolic-ref", "HEAD").trim(), "refs/heads/main");
    assert.equal(git(copy, "for-each-ref", "--format=%(upstream)", "refs/heads/main").trim(), "");
    assert.equal(git(copy, "remote"), "");
  }
});

test("intent-to-add entries are refused before import without running a Git filter", async t => {
  const base = await temporary(t);
  const source = await repository(join(base, "checkout"));
  const path = "intent\nflags: 0.txt";
  await writeFile(join(source, path), "unstaged\n");
  git(source, "add", "-N", "--", path);
  const marker = join(base, "filter-ran");
  await writeFile(join(source, ".gitattributes"), "* filter=canary\n");
  git(source, "config", "filter.canary.clean", `touch '${marker}' && cat`);
  const before = await inventory(source);

  const destination = join(base, "workspace");
  await assert.rejects(importGitWorkspace([source], destination, t.signal), {
    message: /intent-to-add entry for "intent\\nflags: 0\.txt".*git add.*git reset/,
  });
  await assert.rejects(lstat(destination), { code: "ENOENT" });
  await assert.rejects(lstat(marker), { code: "ENOENT" });
  assert.deepEqual(await inventory(source), before);
});

test("unsupported sources are refused by name", async t => {
  const base = await temporary(t);
  const refused = async (sources, pattern) => {
    const destination = join(base, "stage-" + pattern.source.replace(/\W/g, ""));
    await assert.rejects(importGitWorkspace(sources, destination, t.signal), pattern);
    return destination;
  };
  const commit = async path => {
    await writeFile(join(await repository(path), "file.txt"), "base\n");
    git(path, "add", ".");
    git(path, "commit", "-q", "-m", "base");
    return path;
  };

  const submodule = await commit(join(base, "submodule"));
  git(submodule, "update-index", "--add", "--cacheinfo", `160000,${git(submodule, "rev-parse", "HEAD").trim()},vendored`);
  await assert.rejects(lstat(await refused([submodule], /submodule at vendored/)), { code: "ENOENT" });

  const nested = await commit(join(base, "nested"));
  await commit(join(nested, "inner"));
  await refused([nested], /nested repository at inner/);

  const conflict = await commit(join(base, "conflict"));
  git(conflict, "checkout", "-q", "-b", "side");
  await writeFile(join(conflict, "file.txt"), "side\n");
  git(conflict, "commit", "-q", "-am", "side");
  git(conflict, "checkout", "-q", "main");
  await writeFile(join(conflict, "file.txt"), "main\n");
  git(conflict, "commit", "-q", "-am", "main");
  assert.throws(() => git(conflict, "merge", "side"));
  await refused([conflict], /merge, rebase, cherry-pick, revert or bisect in progress/);
  await unlink(join(conflict, ".git", "MERGE_HEAD"));
  await refused([conflict], /unmerged paths/);

  await mkdir(join(submodule, "deeper"));
  await refused([join(submodule, "deeper")], /not the root of a Git working tree/);
  const twin = await commit(join(base, "elsewhere", "Submodule"));
  await assert.rejects(lstat(await refused([submodule, twin], /Two working trees are named Submodule/)), { code: "ENOENT" });

  const plain = await commit(join(base, "plain"));
  const oid = git(plain, "rev-parse", "HEAD").trim();
  for (const [name, pattern] of [["-main", /--base needs the name/], ["main..main", /--base needs the name/], ["main^", /--base needs the name/],
    ["absent", /no branch or tag named absent/], [oid, /no branch or tag named/]]) {
    await assert.rejects(importGitWorkspace([plain], join(base, "based"), t.signal, name), pattern, name);
    await assert.rejects(lstat(join(base, "based")), { code: "ENOENT" });
  }
  for (const name of [".env", ".env.local", ".npmrc", "deep/node_modules/dep.js"]) {
    await mkdir(join(plain, name, ".."), { recursive: true });
    await writeFile(join(plain, name), "secret-canary\n");
    await assert.rejects(importGitWorkspace([plain], join(base, "leaky"), t.signal), error => {
      assert.ok(error.message.includes(`untracked file ${name}`) && !error.message.includes("secret-canary"), error.message);
      return true;
    });
    await assert.rejects(lstat(join(base, "leaky")), { code: "ENOENT" });
    await rm(join(plain, name));
  }

  const cancelled = AbortSignal.abort(new Error("stopped by the caller"));
  await assert.rejects(importGitWorkspace([twin], join(base, "cancelled"), cancelled), /stopped by the caller/);
});

test("Git preflight runs the real command for an unborn branch and refuses a missing base or Git directory", async t => {
  const { workspaceCommand } = await import("../src/environment-check.ts");
  const { workspaceEnv } = await import("../src/environment-store.ts");
  const source = await repository(join(await temporary(t), "checkout"));
  const record = { source: { kind: "git", roots: ["."] } };
  const run = base => {
    const [file, ...args] = workspaceCommand(record, ["sh", "-c", 'echo "$1"', "test", "marker value"], base);
    return execFileSync(file, args, { cwd: source, encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] });
  };
  assert.equal(run(), "marker value\n");
  assert.throws(() => run("main"), /cannot resolve HEAD/);
  git(source, "commit", "--allow-empty", "-qm", "first");
  assert.equal(run("main"), "marker value\n");
  assert.throws(() => run("missing"), { status: 2 });
  await rm(join(source, ".git"), { recursive: true });
  assert.throws(() => run(), /missing Git directory/);
  assert.deepEqual(workspaceEnv({ source: { kind: "git", roots: ["first", "second"] } }), {
    GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: "/workspace/first",
    GIT_CONFIG_KEY_1: "safe.directory", GIT_CONFIG_VALUE_1: "/workspace/second",
  });
});
