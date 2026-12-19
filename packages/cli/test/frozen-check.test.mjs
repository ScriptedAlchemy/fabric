import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { parseCheck } from "../src/environment-check.ts";
import { freezeWorkspace, publishOutputs } from "../src/frozen-check.ts";

const env = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid" };
for (const [name, value] of Object.entries(process.env)) if (!name.startsWith("GIT_")) env[name] = value;
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const sha = text => createHash("sha256").update(text).digest("hex");
const signal = new AbortController().signal;

async function scratch(t, label) {
  const path = await realpath(await mkdtemp(join(tmpdir(), `fabric-frozen-${label}-`)));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

async function leftovers(home) {
  return readdir(join(home, "staging", "frozen-check")).catch(() => []);
}

test("a frozen Git copy keeps HEAD, base, index and dirty files, and later source edits do not reach it", async t => {
  const project = await scratch(t, "git"), home = await scratch(t, "home");
  git(project, "init", "-q", "-b", "main");
  await writeFile(join(project, ".gitignore"), "node_modules/\n");
  await writeFile(join(project, "source.txt"), "v1\n");
  git(project, "add", ".");
  git(project, "commit", "-qm", "first");
  git(project, "branch", "compare");
  git(project, "commit", "--allow-empty", "-qm", "second");
  await writeFile(join(project, "source.txt"), "v2 dirty\n");
  await writeFile(join(project, "staged.txt"), "staged\n");
  git(project, "add", "staged.txt");
  await writeFile(join(project, "staged.txt"), "staged then edited\n");
  await writeFile(join(project, "untracked.txt"), "new\n");
  await mkdir(join(project, "node_modules"));
  await writeFile(join(project, "node_modules", "dep.js"), "ignored\n");
  await mkdir(join(project, "out"));
  await writeFile(join(project, "out", "result.txt"), "an old result\n");

  const stage = await freezeWorkspace(home, project, { roots: ["."], base: "compare", expect: [], outputs: ["out/result.txt"] }, signal);
  const copy = stage.workspace;
  assert.ok(copy.startsWith(join(home, "staging", "frozen-check") + "/"), copy);
  assert.equal((await stat(join(copy, ".."))).mode & 0o777, 0o700);

  assert.equal(await readFile(join(copy, "source.txt"), "utf8"), "v2 dirty\n");
  assert.equal(await readFile(join(copy, "staged.txt"), "utf8"), "staged then edited\n");
  assert.equal(await readFile(join(copy, "untracked.txt"), "utf8"), "new\n");
  assert.equal(await lstat(join(copy, "node_modules")).catch(() => "absent"), "absent");
  assert.equal(await lstat(join(copy, "out", "result.txt")).catch(() => "absent"), "absent");
  assert.equal(await readFile(join(project, "out", "result.txt"), "utf8"), "an old result\n");

  assert.equal(git(copy, "rev-parse", "HEAD"), git(project, "rev-parse", "HEAD"));
  assert.equal(git(copy, "rev-parse", "compare"), git(project, "rev-parse", "compare"));
  assert.equal(git(copy, "ls-files", "--stage"), git(project, "ls-files", "--stage"));
  assert.equal(git(copy, "show", ":staged.txt"), "staged");
  assert.deepEqual(stage.input.roots.map(({ root, head, base }) => ({ root, head, base })),
    [{ root: ".", head: git(project, "rev-parse", "HEAD"), base: git(project, "rev-parse", "compare") }]);
  assert.equal(stage.input.kind, "git");
  assert.equal(stage.input.source, project);

  const source = stage.entries.find(entry => entry.path === "source.txt");
  assert.deepEqual(source, { path: "source.txt", type: "file", mode: (await stat(join(project, "source.txt"))).mode & 0o7777, size: 9, sha256: sha("v2 dirty\n") });
  assert.ok(!stage.entries.some(entry => entry.path === ".git" || entry.path.startsWith(".git/")));
  assert.equal(stage.input.digest, sha(stage.entries.map(entry => JSON.stringify(entry) + "\n").join("")));
  assert.equal(stage.input.files, stage.entries.filter(entry => entry.type === "file").length);

  const [original, copied] = await Promise.all([stat(join(project, "source.txt")), stat(join(copy, "source.txt"))]);
  assert.notEqual(copied.ino, original.ino);
  assert.equal(copied.nlink, 1);
  await writeFile(join(project, "source.txt"), "v3 while the check runs\n");
  git(project, "commit", "-qam", "third");
  assert.equal(await readFile(join(copy, "source.txt"), "utf8"), "v2 dirty\n");
  assert.equal(git(copy, "rev-parse", "HEAD"), stage.input.roots[0].head);

  await stage.discard();
  assert.deepEqual(await leftovers(home), []);
});

test("a directory without Git is copied whole with its links and modes; special files and a stray base are refused", async t => {
  const project = await scratch(t, "plain"), home = await scratch(t, "home");
  await mkdir(join(project, "bin"));
  await writeFile(join(project, "bin", "tool"), "#!/bin/sh\n", { mode: 0o755 });
  await chmod(join(project, "bin", "tool"), 0o755);
  await writeFile(join(project, ".hidden"), "kept\n");
  await symlink("bin/tool", join(project, "tool"));

  const stage = await freezeWorkspace(home, project, { roots: [], base: undefined, expect: [], outputs: [] }, signal);
  assert.equal(stage.input.kind, "directory");
  assert.deepEqual(stage.input.roots, []);
  assert.deepEqual(stage.entries, [
    { path: ".hidden", type: "file", mode: (await stat(join(project, ".hidden"))).mode & 0o7777, size: 5, sha256: sha("kept\n") },
    { path: "bin", type: "directory", mode: (await stat(join(project, "bin"))).mode & 0o7777 },
    { path: "bin/tool", type: "file", mode: 0o755, size: 10, sha256: sha("#!/bin/sh\n") },
    { path: "tool", type: "symlink", target: "bin/tool" },
  ]);
  assert.equal(await readlink(join(stage.workspace, "tool")), "bin/tool");
  await writeFile(join(project, "bin", "tool"), "#!/bin/sh\nexit 1\n");
  assert.equal(await readFile(join(stage.workspace, "bin", "tool"), "utf8"), "#!/bin/sh\n");
  await stage.discard();

  await assert.rejects(freezeWorkspace(home, project, { roots: [], base: "main", expect: [], outputs: [] }, signal), /--base needs a Git workspace/);
  execFileSync("mkfifo", [join(project, "bin", "pipe")]);
  await assert.rejects(freezeWorkspace(home, project, { roots: [], base: undefined, expect: [], outputs: [] }, signal), /special file/);
  assert.deepEqual(await leftovers(home), []);
});

test("a declared output that is a directory or lies below a file is refused before any copy is kept", async t => {
  const project = await scratch(t, "outputs"), home = await scratch(t, "home");
  await mkdir(join(project, "dist"));
  await writeFile(join(project, "notes"), "a file\n");
  for (const output of ["dist", "notes/result"]) {
    await assert.rejects(freezeWorkspace(home, project, { roots: [], base: undefined, expect: [], outputs: [output] }, signal), /Declared output/);
  }
  assert.deepEqual(await leftovers(home), []);
  assert.equal(await readFile(join(project, "notes"), "utf8"), "a file\n");
});

test("declared outputs publish as one group bound to the frozen input only when every one is a regular file", async t => {
  const project = await scratch(t, "publish"), home = await scratch(t, "home");
  await writeFile(join(project, "input.txt"), "input\n");
  const outputs = ["out/a.bin", "out/b.txt"];
  const stage = await freezeWorkspace(home, project, { roots: [], base: undefined, expect: [], outputs }, signal);
  t.after(() => stage.discard());

  await writeFile(join(stage.workspace, "out"), "replaced parent");
  const broken = await publishOutputs(home, "job-1", stage, outputs, signal);
  assert.equal(broken.problems.length, 2);
  assert.match(broken.problems[0], /non-directory/);
  await rm(join(stage.workspace, "out"));
  await mkdir(join(stage.workspace, "out"));
  await writeFile(join(stage.workspace, "out", "a.bin"), Buffer.of(0, 255, 1));
  await symlink("../input.txt", join(stage.workspace, "out", "b.txt"));
  const linked = await publishOutputs(home, "job-1", stage, outputs, signal);
  assert.deepEqual(linked, { problems: ["out/b.txt is or lies below a symbolic link"] });
  await rm(join(stage.workspace, "out", "b.txt"));
  assert.deepEqual(await publishOutputs(home, "job-1", stage, outputs, signal), { problems: ["out/b.txt is missing after the check"] });
  assert.deepEqual(await readdir(join(home, "artifacts")), []);

  await writeFile(join(stage.workspace, "out", "b.txt"), "result\n");
  await assert.rejects(publishOutputs(home, "cancelled", stage, outputs, AbortSignal.abort()), { name: "AbortError" });
  assert.deepEqual(await readdir(join(home, "artifacts")), []);
  const { artifacts, problems } = await publishOutputs(home, "job-1", stage, outputs, signal);
  assert.deepEqual(problems, []);
  assert.equal(artifacts.directory, join(home, "artifacts", "job-1"));
  assert.equal(artifacts.input, stage.input.digest);
  const expected = [
    { path: "out/a.bin", sha256: createHash("sha256").update(Buffer.of(0, 255, 1)).digest("hex"), size: 3 },
    { path: "out/b.txt", sha256: sha("result\n"), size: 7 },
  ];
  assert.deepEqual(artifacts.outputs, expected);
  assert.deepEqual(await readFile(join(artifacts.directory, "files", "out", "a.bin")), Buffer.of(0, 255, 1));
  assert.equal(await readFile(join(artifacts.directory, "files", "out", "b.txt"), "utf8"), "result\n");
  const manifest = JSON.parse(await readFile(artifacts.manifest, "utf8"));
  assert.equal(manifest.job, "job-1");
  assert.equal(manifest.input.digest, sha(manifest.entries.map(entry => JSON.stringify(entry) + "\n").join("")));
  assert.deepEqual(manifest.entries, [{ path: "input.txt", type: "file", mode: manifest.entries[0].mode, size: 6, sha256: sha("input\n") }]);
  assert.deepEqual(manifest.outputs, expected);
  assert.equal((await stat(artifacts.manifest)).mode & 0o777, 0o600);
  assert.equal((await stat(join(home, "artifacts"))).mode & 0o777, 0o700);
  assert.deepEqual(await readdir(project), ["input.txt"]);
});

test("--output needs --frozen and a distinct relative file path outside .git", () => {
  assert.throws(() => parseCheck(["red", "--output", "dist/app", "--", "true"]), /--output needs --frozen/);
  for (const bad of [["../x"], ["/x"], ["a//b"], [".git/x"], ["a", "A"], ["dist", "dist/app"]]) {
    assert.throws(() => parseCheck(["red", "--frozen", ...bad.flatMap(path => ["--output", path]), "--", "true"]), /--output/, bad.join(" "));
  }
  const parsed = parseCheck(["red", "--frozen", "--output", "dist/app", "--output", "dist/app.map", "--", "make"]);
  assert.equal(parsed.frozen, true);
  assert.deepEqual(parsed.outputs, ["dist/app", "dist/app.map"]);
  assert.equal(parseCheck(["red", "--", "true"]).frozen, false);
});
