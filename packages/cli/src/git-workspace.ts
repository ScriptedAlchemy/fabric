import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { constants } from "node:fs";
import { chmod, copyFile, lstat, mkdir, readlink, realpath, symlink, utimes } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { UsageError } from "./usage.ts";

interface GitOptions {
  input?: string;
  /** Exit status 1 is the answer "no", returned as an empty string. */
  optional?: boolean;
  /** Read the user's own configuration, which names their ignore file. */
  userConfig?: boolean;
  alternates?: string;
}

export const fixed = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.logAllRefUpdates=false"];
const CE_INTENT_TO_ADD = 1 << 29;

/** This process's environment without the variables that point Git at another repository. */
export function gitEnvironment() {
  const env: NodeJS.ProcessEnv = { GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };
  for (const [name, value] of Object.entries(process.env)) if (!name.startsWith("GIT_")) env[name] = value;
  return env;
}

export function git(cwd: string, args: readonly string[], signal: AbortSignal, options: GitOptions = {}) {
  const env = gitEnvironment();
  if (!options.userConfig) Object.assign(env, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" });
  if (options.alternates) env.GIT_ALTERNATE_OBJECT_DIRECTORIES = JSON.stringify(options.alternates);
  return new Promise<string>((resolve, reject) => {
    const child = execFile("git", [...fixed, ...args], { cwd, env, signal, maxBuffer: Infinity }, (error, stdout, stderr) => {
      if (!error || options.optional && error.code === 1) resolve(error ? "" : stdout);
      else if (signal.aborted) reject(signal.reason);
      else reject(new Error(`git ${args[0]} failed for ${cwd}: ${stderr.trim().split("\n")[0] || error.message}`));
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(options.input ?? "");
  });
}

export async function worktreeIdentity(root: string, signal: AbortSignal) {
  const file = await lstat(join(root, ".git"), { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!file?.isFile()) return;
  const head = await git(root, ["rev-parse", "-q", "--verify", "HEAD"], signal, { optional: true });
  const branch = await git(root, ["symbolic-ref", "-q", "HEAD"], signal, { optional: true });
  return createHash("sha256").update([root, file.dev, file.ino, file.birthtimeNs, head, branch].join("\0")).digest("hex");
}

function list(output: string, source: string) {
  if (output.includes("\uFFFD")) throw new UsageError(`${source} has a file name that is not UTF-8.`);
  return output.split("\0").filter(Boolean);
}

export interface GitFiles {
  /** Tracked files whose working-tree content is the staged blob, which Git can stream without opening each file. */
  readonly blobs: readonly { readonly path: string; readonly mode: number; readonly oid: string }[];
  /** Files to read from disk: changed, untracked and unignored, converted on checkout, or submodules. */
  readonly disk: readonly string[];
}

// Checkout writes these attributes' content differently from the staged blob.
const converting = new Set(["filter", "ident", "working-tree-encoding"]);

/**
 * Git's own answer to which files a directory holds, tracked or untracked and unignored, relative to `directory`, or
 * undefined outside a Git working tree. An untracked nested repository is listed with a trailing slash.
 */
export async function projectGitFiles(directory: string, signal: AbortSignal): Promise<GitFiles | undefined> {
  const user = { userConfig: true };
  const inside = await git(directory, ["rev-parse", "--is-inside-work-tree"], signal, { ...user, optional: true }).catch(() => "");
  if (inside.trim() !== "true") return;
  const [staged, changed, untracked, autocrlf, eol] = await Promise.all([
    git(directory, ["ls-files", "-s", "-v", "-z"], signal, user),
    git(directory, ["diff-files", "-z", "--name-only", "--relative"], signal, user),
    git(directory, ["ls-files", "-o", "--exclude-standard", "-z"], signal, user),
    git(directory, ["config", "--get", "core.autocrlf"], signal, { ...user, optional: true }),
    git(directory, ["config", "--get", "core.eol"], signal, { ...user, optional: true }),
  ]);
  const disk = new Set([...list(changed, directory), ...list(untracked, directory)]);
  const tracked = new Map<string, { mode: number; oid: string }>();
  for (const line of list(staged, directory)) {
    const [, tag, mode, oid, stage, path] = /^(\S) (\d+) ([0-9a-f]+) (\d)\t([^]+)$/.exec(line) ?? [];
    if (!tag || !mode || !oid || !path) throw new Error(`git ls-files printed an index entry for ${directory} that Fabric cannot read.`);
    if (tag === "S") continue;
    // Unmerged, assumed unchanged and submodule entries say nothing reliable about the file on disk.
    if (stage !== "0" || tag !== tag.toUpperCase() || mode === "160000") disk.add(path);
    else tracked.set(path, { mode: parseInt(mode, 8), oid });
  }
  // Only these write CRLF on checkout. core.autocrlf=input converts on commit alone.
  const textConverts = autocrlf.trim() === "true" || eol.trim() === "crlf";
  const paths = [...tracked.keys()].filter(path => !disk.has(path));
  if (paths.length) {
    const attributes = list(await git(directory, ["check-attr", "-z", "--stdin", ...converting, "eol", "text"], signal,
      { ...user, input: paths.join("\0") + "\0" }), directory);
    for (let at = 0; at + 2 < attributes.length; at += 3) {
      const [path, name, value] = [attributes[at]!, attributes[at + 1]!, attributes[at + 2]!];
      if (value === "unspecified" || value === "unset") continue;
      if (converting.has(name) || name === "eol" && value === "crlf" || name === "text" && textConverts) disk.add(path);
    }
  }
  return {
    blobs: [...tracked].filter(([path]) => !disk.has(path)).map(([path, { mode, oid }]) => ({ path, mode, oid })),
    disk: [...disk].sort(),
  };
}

/** Stream each object's content, in order, through one `git cat-file --batch`. */
export async function* gitBlobs(directory: string, oids: readonly string[], signal: AbortSignal): AsyncGenerator<Buffer> {
  // An empty line asks cat-file for an object with no name.
  if (!oids.length) return;
  const child = spawn("git", [...fixed, "cat-file", "--batch"], { cwd: directory, env: gitEnvironment(), signal, stdio: ["pipe", "pipe", "pipe"] });
  const exited = new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
  exited.catch(() => {});
  let stderr = "";
  child.stderr.on("data", (bytes: Buffer) => { stderr += bytes; });
  child.stdin.on("error", () => {});
  child.stdin.end(oids.join("\n") + "\n");
  // Chunks wait in `parts` until the next header or body is complete, so a large blob is joined once.
  let parts: Buffer[] = [], held = 0, needed = 0, index = 0;
  try {
    for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
      parts.push(chunk);
      held += chunk.length;
      if (held < needed) continue;
      let buffer = parts.length === 1 ? parts[0]! : Buffer.concat(parts, held);
      for (;;) {
        const end = buffer.indexOf(10);
        if (end < 0) { needed = buffer.length + 1; break; }
        const [oid, type, size] = buffer.subarray(0, end).toString().split(" ");
        if (oid !== oids[index] || type === "missing" || size === undefined) throw new Error(`git cat-file could not read ${oids[index]} in ${directory}.`);
        const length = Number(size);
        if (buffer.length < end + 1 + length + 1) { needed = end + 1 + length + 1; break; }
        yield buffer.subarray(end + 1, end + 1 + length);
        buffer = buffer.subarray(end + 1 + length + 1);
        index++;
        needed = 0;
      }
      parts = buffer.length ? [buffer] : [];
      held = buffer.length;
    }
    const code = await exited;
    if (code !== 0 || index !== oids.length) throw new Error(`git cat-file failed in ${directory}: ${stderr.trim() || `exit ${code}`}`);
  } finally { child.kill(); }
}

/** Everything the import reads from a source's Git state, compared again at the end to catch a moving source. */
async function snapshot(source: string, base: string | undefined, signal: AbortSignal) {
  const name = async (revision: string) =>
    (await git(source, ["rev-parse", "-q", "--verify", "--symbolic-full-name", "--end-of-options", revision], signal, { optional: true })).trim();
  const commit = async (revision: string) =>
    (await git(source, ["rev-parse", "-q", "--verify", "--end-of-options", revision + "^{commit}"], signal, { optional: true })).trim();
  const branch = (await git(source, ["symbolic-ref", "-q", "HEAD"], signal, { optional: true })).trim();
  const head = await commit("HEAD");
  // Older Git exits 128 for @{upstream} on an unpublished branch, even with rev-parse -q.
  const tracking = branch && head ? (await git(source, ["for-each-ref", "--format=%(upstream)", branch], signal)).trim() : "";
  const upstream = tracking && await name(tracking);
  const baseRef = base === undefined ? "" : await name(base);
  const staged = await git(source, ["ls-files", "-v", "-s", "-z", "--debug"], signal);
  if (staged.includes("\uFFFD")) throw new UsageError(`${source} has a file name that is not UTF-8.`);
  const index: string[] = [];
  const entry = /([^\0\t]+\t([^\0]+))\0  ctime: [^\0\n]*\n  mtime: [^\0\n]*\n  dev: [^\0\n]*\n  uid: [^\0\n]*\n  size: [^\0\n]*\tflags: ([0-9a-f]+)\n/gy;
  while (entry.lastIndex < staged.length) {
    const [, line, path, flags] = entry.exec(staged) ?? [];
    if (!line || !path || !flags) throw new Error(`git ls-files printed index metadata for ${source} that Fabric cannot read.`);
    if ((parseInt(flags, 16) & CE_INTENT_TO_ADD) !== 0) {
      throw new UsageError(`${source} has an intent-to-add entry for ${JSON.stringify(path)}. Stage the file with git add or clear the entry with git reset -- <path> before importing.`);
    }
    index.push(line);
  }
  return {
    branch, head, upstream, baseRef,
    targets: [upstream && await commit(upstream), baseRef && await commit(baseRef)],
    index,
    untracked: list(await git(source, ["ls-files", "-o", "--exclude-standard", "-z"], signal, { userConfig: true }), source),
  };
}

async function copyFiles(source: string, root: string, paths: Iterable<string>, tracked: boolean, signal: AbortSignal) {
  // Git never follows a symlink to reach a path, so a file below one is deleted as far as the index knows.
  const direct = new Map<string, boolean>();
  for (const path of paths) {
    signal.throwIfAborted();
    const from = join(source, path), to = join(root, path), folder = dirname(from);
    if (!direct.has(folder)) direct.set(folder, await realpath(folder).catch(() => undefined) === folder);
    if (!direct.get(folder)) {
      if (tracked) continue;
      throw new Error(`Source changed while importing ${from}. Retry with a quiescent workspace.`);
    }
    const before = await lstat(from, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      // A tracked file may be deleted in the working tree. An untracked one was just listed.
      if (!tracked || error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    });
    if (!before || before.isDirectory()) continue;
    await mkdir(dirname(to), { recursive: true });
    if (before.isSymbolicLink()) await symlink(await readlink(from), to);
    else if (before.isFile()) {
      await copyFile(from, to, constants.COPYFILE_FICLONE);
      await chmod(to, Number(before.mode & 0o777n));
      await utimes(to, Number(before.atimeNs) / 1e9, Number(before.mtimeNs) / 1e9);
    } else throw new UsageError(`Cannot import special file ${from} into an environment.`);
    const after = await lstat(from, { bigint: true });
    if (before.ino !== after.ino || before.dev !== after.dev || before.ctimeNs !== after.ctimeNs) {
      throw new Error(`Source changed while importing ${from}. Retry with a quiescent workspace.`);
    }
  }
}

const sensitive = /(^|\/)(node_modules|\.npmrc|\.env(\.[^/]*)?)(\/|$)/;

async function importWorktree(source: string, root: string, base: string | undefined, signal: AbortSignal) {
  const [gitDirectory, commonDirectory, top, format] = (await git(source,
    ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-toplevel", "--show-object-format"], signal)).split("\n");
  if (!gitDirectory || !commonDirectory || !format || !top || top !== await realpath(source)) {
    throw new UsageError(`${source} is not the root of a Git working tree.`);
  }
  for (const state of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG", "rebase-merge", "rebase-apply"]) {
    if (await lstat(join(gitDirectory, state)).catch(() => undefined)) {
      throw new UsageError(`${source} has a merge, rebase, cherry-pick, revert or bisect in progress. Finish or abort it before importing.`);
    }
  }
  const named = base === undefined || !base.startsWith("-") &&
    await git(source, ["check-ref-format", "--allow-onelevel", base], signal).then(() => true, () => false);
  signal.throwIfAborted();
  if (!named) throw new UsageError("--base needs the name of a branch or tag.");

  const first = await snapshot(source, base, signal);
  if (!first.branch && !first.head) throw new UsageError(`${source} has no usable HEAD.`);
  if (base !== undefined && (!/^refs\/(heads|remotes|tags)\//.test(first.baseRef) || !first.targets[1])) {
    throw new UsageError(`${source} has no branch or tag named ${base} that names a commit.`);
  }
  const entries = first.index.map(line => {
    const [, tag, mode, oid, stage, path] = /^(\S) (\d+) ([0-9a-f]+) (\d)\t([^]+)$/.exec(line) ?? [];
    if (!tag || !oid || !path) throw new Error(`git ls-files printed an index entry for ${source} that Fabric cannot read.`);
    if (stage !== "0") throw new UsageError(`${source} has unmerged paths. Resolve them before importing.`);
    if (mode === "160000") throw new UsageError(`${source} has a submodule at ${path}. Fabric cannot import submodules.`);
    if (tag.toUpperCase() === "S") throw new UsageError(`${source} is a sparse checkout. Fabric cannot import files Git skips.`);
    return { oid, path, info: line.slice(2) };
  });
  for (const path of first.untracked) {
    if (path.endsWith("/")) throw new UsageError(`${source} has a nested repository at ${path}. Fabric cannot import nested repositories.`);
    if (sensitive.test(path)) throw new UsageError(`${source} has the untracked file ${path}. Exclude it with an ignore rule or move it outside the tree before importing.`);
  }

  await mkdir(root, { mode: 0o700 });
  await git(root, ["init", "-q", "--template=", "--object-format=" + format], signal);
  const wanted = new Set([first.head && (first.branch || "HEAD"), first.upstream, first.baseRef].filter(Boolean));
  if (wanted.size) {
    await git(root, ["fetch", "-q", "--no-tags", "--no-write-fetch-head", "--no-auto-maintenance", "--no-recurse-submodules", "--update-head-ok",
      "--", top, ...[...wanted].map(ref => ref === "HEAD" ? ref : `+${ref}:${ref}`)], signal);
  }
  await git(root, first.branch ? ["symbolic-ref", "HEAD", first.branch] : ["update-ref", "--no-deref", "HEAD", first.head], signal);
  if (first.upstream) {
    // The upstream is a ref of this repository now. No remote is configured, so nothing here can reach the network.
    const section = "branch." + first.branch.replace(/^refs\/heads\//, "");
    await git(root, ["config", section + ".remote", "."], signal);
    await git(root, ["config", section + ".merge", first.upstream], signal);
  }

  // Staged blobs are reachable from no ref. Pack the ones the fetch left behind straight into the new repository.
  if (entries.length) {
    const missing = (await git(root, ["cat-file", "--batch-check"], signal, { input: [...new Set(entries.map(entry => entry.oid))].join("\n") + "\n" }))
      .split("\n").filter(line => line.endsWith(" missing")).map(line => line.slice(0, -8));
    if (missing.length) {
      await git(root, ["pack-objects", "-q", join(root, ".git", "objects", "pack", "pack")], signal,
        { input: missing.join("\n") + "\n", alternates: join(commonDirectory, "objects") });
    }
    await git(root, ["update-index", "-z", "--index-info"], signal, { input: entries.map(entry => entry.info + "\0").join("") });
  }

  await copyFiles(top, root, entries.map(entry => entry.path), true, signal);
  await copyFiles(top, root, first.untracked, false, signal);
  if (JSON.stringify(await snapshot(source, base, signal)) !== JSON.stringify(first)) {
    throw new Error(`Source changed while importing ${source}. Retry with a quiescent workspace.`);
  }
}

/**
 * Builds a self-contained Git repository at `destination` from each source working tree: its branch or detached HEAD
 * with that commit's history, its index, and its tracked and unignored files as they are on disk. The branch's upstream
 * and `base`, a branch or tag every source must have, keep their names and bring their history. Other branches and tags
 * stay behind. One source becomes `destination` itself; several become directories under it named after their sources.
 * Nothing is written to a source.
 */
export async function importGitWorkspace(sources: readonly string[], destination: string, signal: AbortSignal, base?: string): Promise<void> {
  const [only] = sources;
  if (only === undefined) throw new UsageError("Name at least one Git working tree to import.");
  if (sources.length === 1) return importWorktree(only, destination, base, signal);
  const names = sources.map(source => basename(source));
  // Compared without case, because a case-insensitive filesystem would merge the two.
  const repeated = names.find((name, index) => !name || names.findIndex(other => other.toLowerCase() === name.toLowerCase()) !== index);
  if (repeated !== undefined) throw new UsageError(`Two working trees are named ${repeated}. Import working trees with distinct directory names.`);
  await mkdir(destination, { mode: 0o700 });
  for (const source of sources) await importWorktree(source, join(destination, basename(source)), base, signal);
}
