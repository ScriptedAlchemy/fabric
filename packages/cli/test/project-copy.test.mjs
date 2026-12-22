import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { copiedCommand, stageProjectCopy } from "../src/project-copy.ts";

const env = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_OPTIONAL_LOCKS: "0",
  GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid" };
for (const [name, value] of Object.entries(process.env)) if (!name.startsWith("GIT_")) env[name] = value;
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

async function temporary(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "fpc-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

/** Unpack a staged copy with the system tar and describe every entry: file contents and modes, link targets. */
async function unpacked(t, stage) {
  const into = await temporary(t);
  execFileSync("tar", ["-xf", join(stage.archiveDirectory, "project.tar"), "-C", into]);
  const found = {};
  for (const entry of await readdir(into, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name), name = path.slice(into.length + 1);
    if (entry.isSymbolicLink()) found[name] = `-> ${await readlink(path)}`;
    else if (entry.isFile()) found[name] = `${((await lstat(path)).mode & 0o777).toString(8)} ${await readFile(path, "utf8")}`;
  }
  return found;
}

test("a project copy holds the working tree Git shows, without ignored files, history or declared outputs", async t => {
  const root = await temporary(t);
  const project = join(root, "project");
  await mkdir(join(project, "pkg"), { recursive: true });
  git(project, "init", "-q", "-b", "main");
  await writeFile(join(project, ".gitignore"), "node_modules/\ndist/\n", { mode: 0o644 });
  await writeFile(join(project, ".gitattributes"), "windows.txt eol=crlf\n", { mode: 0o644 });
  const file = (path, text, mode = 0o644) => writeFile(join(project, path), text, { mode });
  for (const name of ["clean.txt", "edited.txt", "gone.txt", "build.txt"]) await file(name, `${name} committed\n`);
  await file("windows.txt", "one\r\ntwo\r\n");
  await writeFile(join(project, "run.sh"), "#!/bin/sh\n", { mode: 0o755 });
  await writeFile(join(project, "pkg", "inner.txt"), "inner\n", { mode: 0o644 });
  await symlink("clean.txt", join(project, "link"));
  git(project, "add", ".");
  git(project, "commit", "-q", "-m", "base");
  await file("edited.txt", "edited on disk\n");
  await unlink(join(project, "gone.txt"));
  await file("new.txt", "untracked\n");
  await symlink("new.txt", join(project, "new-link"));
  await mkdir(join(project, "node_modules", "dep"), { recursive: true });
  await writeFile(join(project, "node_modules", "dep", "index.js"), "host binary\n");
  await mkdir(join(project, "dist"));
  await writeFile(join(project, "dist", "out.js"), "stale build\n");

  const stage = await stageProjectCopy(join(root, "home"), project, ["build.txt"], AbortSignal.timeout(60_000));
  t.after(() => stage.discard());
  assert.deepEqual(await unpacked(t, stage), {
    ".gitattributes": "644 windows.txt eol=crlf\n",
    ".gitignore": "644 node_modules/\ndist/\n",
    "clean.txt": "644 clean.txt committed\n",
    "edited.txt": "644 edited on disk\n",
    // Git stores this file with LF endings and writes CRLF on checkout, so the copy reads the disk.
    "windows.txt": "644 one\r\ntwo\r\n",
    "link": "-> clean.txt",
    "new.txt": "644 untracked\n",
    "new-link": "-> new.txt",
    "pkg/inner.txt": "644 inner\n",
    "run.sh": "755 #!/bin/sh\n",
  });
  assert.equal(stage.gitDirectory, join(project, ".git"));
  assert.equal(await readFile(join(stage.archiveDirectory, "outputs"), "utf8"), "build.txt\n");
  assert.equal(stage.input.files, 8);
  assert.equal(stage.input.bytes, stage.entries.reduce((sum, entry) => sum + (entry.size ?? 0), 0));
  assert.match(stage.input.digest, /^[0-9a-f]{64}$/);
  await stage.discard();
  await assert.rejects(lstat(stage.archiveDirectory), { code: "ENOENT" });
});

test("a linked worktree keeps its .git pointer and a plain directory leaves node_modules behind", async t => {
  const root = await temporary(t);
  const main = join(root, "main");
  await mkdir(main);
  git(main, "init", "-q", "-b", "main");
  await writeFile(join(main, "tracked.txt"), "tracked\n");
  git(main, "add", ".");
  git(main, "commit", "-q", "-m", "base");
  const linked = join(root, "linked");
  git(main, "worktree", "add", "-q", "-b", "feature", linked);
  // Every tracked file is changed on disk, so Git streams nothing and the copy reads the disk alone.
  await writeFile(join(linked, "tracked.txt"), "changed\n");
  const worktree = await stageProjectCopy(join(root, "home"), linked, [], AbortSignal.timeout(60_000));
  t.after(() => worktree.discard());
  const files = await unpacked(t, worktree);
  assert.deepEqual(Object.keys(files).sort(), [".git", "tracked.txt"]);
  assert.match(files["tracked.txt"], /^6[46]4 changed\n$/);
  assert.match(files[".git"], /^6[46]4 gitdir: /);
  assert.equal(worktree.gitDirectory, undefined);

  const plain = join(root, "plain");
  await mkdir(join(plain, "node_modules", "dep"), { recursive: true });
  await mkdir(join(plain, "src"));
  await writeFile(join(plain, "node_modules", "dep", "index.js"), "host binary\n");
  await writeFile(join(plain, "src", "main.js"), "main\n", { mode: 0o644 });
  await writeFile(join(plain, ".env"), "KEY=value\n", { mode: 0o644 });
  const directory = await stageProjectCopy(join(root, "home"), plain, [], AbortSignal.timeout(60_000));
  t.after(() => directory.discard());
  assert.deepEqual(await unpacked(t, directory), { ".env": "644 KEY=value\n", "src/main.js": "644 main\n" });
  assert.equal(directory.input.kind, "directory");
});

test("the guest prelude unpacks the copy, keeps the command's status and hands back declared outputs", {
  skip: process.platform !== "linux" && "needs Linux",
}, async t => {
  const root = await temporary(t);
  const project = join(root, "project");
  await mkdir(project);
  await writeFile(join(project, "input"), "hello\n");
  await writeFile(join(project, "padding"), Buffer.alloc(2 * 1024 * 1024 + 1, 42));
  await writeFile(join(project, "result.txt"), "stale\n");
  const stage = await stageProjectCopy(join(root, "home"), project, ["out/result.txt"], AbortSignal.timeout(60_000));
  t.after(() => stage.discard());
  const workspace = join(root, "workspace");
  // The guest paths, moved under this test's directory.
  const run = (...command) => {
    const [shell, flag, script, ...rest] = copiedCommand(command, workspace);
    const local = script.replaceAll("/var/tmp", root).replaceAll("/fabric-project", stage.archiveDirectory)
      .replaceAll("/fabric-outputs", stage.outputsDirectory).replaceAll("/workspace", workspace);
    return spawnSync(shell, [flag, local, ...rest], { encoding: "utf8" });
  };
  const failed = run("sh", "-c", "mkdir out; cat input > out/result.txt; exit 3");
  assert.equal(failed.status, 3, failed.stderr);
  // The folders of declared outputs are there from the start. A failed command leaves no file in them.
  const left = await readdir(stage.outputsDirectory, { recursive: true, withFileTypes: true });
  assert.deepEqual(left.filter(entry => !entry.isDirectory()), []);
  await rm(workspace, { recursive: true });
  const passed = run("sh", "-c", "pwd; mkdir out; cat input > out/result.txt");
  assert.equal(passed.status, 0, passed.stderr);
  assert.equal(passed.stdout, workspace + "\n");
  assert.deepEqual(await readFile(join(workspace, "padding")), await readFile(join(project, "padding")));
  assert.equal(await readFile(join(stage.outputsDirectory, "out", "result.txt"), "utf8"), "hello\n");
  assert.equal(await readFile(join(project, "result.txt"), "utf8"), "stale\n");
});

test("short reads in the first archive range cannot leave a hole before the next range", async t => {
  const { createKernel } = await import("unkernel/node");
  const vm = await createKernel({ worker: false });
  t.after(() => vm.stop());
  const [shell, flag, script, ...args] = copiedCommand(["cmp", "/tmp/data", "data"], "/workspace");
  // A pipe delivers the complete input in short reads to the first BusyBox dd. Later readers seek normally.
  const fixture = `mkdir -p /var/tmp /fabric-project
head -c 2097152 /dev/zero | tr '\\000' X > /tmp/data
tar -cf /fabric-project/project.tar -C /tmp data
dd() {
  case " $* " in
    *" skip=0 "*)
      echo piped
      shift
      cat /fabric-project/project.tar | command dd "$@" ;;
    *) command dd "$@" ;;
  esac
}`;
  const result = await vm.exec(shell, [flag, fixture + "\n" + script, ...args]);
  assert.equal(result.exitCode, 0, result.stdout + result.stderr);
  assert.equal(result.stdout, "piped\n");
});
