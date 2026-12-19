import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { chmod, copyFile, lstat, mkdir, mkdtemp, open, readdir, readlink, rename, symlink, utimes } from "node:fs/promises";
import { dirname, join } from "node:path";
import { privateDirectory, privateWrite } from "@fabric/provider/provider-identity";
import { compare, sourceIdentity } from "./check-inputs.ts";
import type { Expectation, FrozenEntry, FrozenInput, PublishedArtifacts, SourceIdentity } from "./check-inputs.ts";
import { present, removeTree, safeWorkspacePath } from "./environment-store.ts";
import { importGitWorkspace } from "./git-workspace.ts";
import { stagingDirectory } from "./staging.ts";
import { UsageError } from "./usage.ts";

export function parseOutputs(values: readonly string[]) {
  const seen = new Set<string>();
  for (const path of values) {
    try { safeWorkspacePath(path); }
    catch { throw new UsageError(`--output needs a relative file path inside the workspace, not ${JSON.stringify(path)}.`); }
    // The guest reads the declared outputs one per line.
    if (path.includes("\n")) throw new UsageError(`--output cannot name a path with a line break: ${JSON.stringify(path)}.`);
    if (path.toLowerCase().split("/").includes(".git")) throw new UsageError(`--output cannot name a path inside .git: ${path}.`);
    // Compared without case, because a case-insensitive filesystem would merge the two.
    const key = path.toLowerCase();
    if (seen.has(key)) throw new UsageError(`--output names ${path} twice.`);
    seen.add(key);
  }
  for (const path of seen) for (const other of seen) {
    if (other.startsWith(path + "/")) throw new UsageError(`--output ${path} contains another declared output.`);
  }
  return [...values];
}

function sameFile(before: { ino: bigint; dev: bigint; ctimeNs: bigint; mtimeNs: bigint; size: bigint },
  after: typeof before) {
  return before.ino === after.ino && before.dev === after.dev && before.ctimeNs === after.ctimeNs &&
    before.mtimeNs === after.mtimeNs && before.size === after.size;
}

async function names(directory: string) {
  return (await readdir(directory, { encoding: "buffer" })).sort(Buffer.compare).map(bytes => {
    if (!isUtf8(bytes)) throw new UsageError(`${directory} has a file name that is not UTF-8.`);
    return bytes.toString();
  });
}

async function copyDirectory(from: string, to: string, signal: AbortSignal) {
  const before = await lstat(from, { bigint: true });
  await mkdir(to, { mode: 0o700 });
  for (const name of await names(from)) {
    signal.throwIfAborted();
    const source = join(from, name), target = join(to, name);
    const info = await lstat(source, { bigint: true });
    if (info.isDirectory()) await copyDirectory(source, target, signal);
    else if (info.isSymbolicLink()) await symlink(await readlink(source), target);
    else if (info.isFile()) {
      await copyFile(source, target, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
      await chmod(target, Number(info.mode & 0o777n));
      await utimes(target, Number(info.atimeNs) / 1e9, Number(info.mtimeNs) / 1e9);
    } else throw new UsageError(`Cannot freeze special file ${source}.`);
    if (!info.isDirectory() && !sameFile(info, await lstat(source, { bigint: true }))) {
      throw new Error(`Source changed while freezing ${source}. Retry with a quiescent workspace.`);
    }
  }
  if (!sameFile(before, await lstat(from, { bigint: true }))) {
    throw new Error(`Source changed while freezing ${from}. Retry with a quiescent workspace.`);
  }
  await chmod(to, Number(before.mode & 0o777n) | 0o700);
}

async function stagedEntries(workspace: string, excluded: ReadonlySet<string>, signal: AbortSignal) {
  const entries: FrozenEntry[] = [];
  const walk = async (relative: string) => {
    for (const name of await names(relative ? join(workspace, relative) : workspace)) {
      signal.throwIfAborted();
      const path = relative ? relative + "/" + name : name;
      if (excluded.has(path)) continue;
      const file = join(workspace, path);
      const info = await lstat(file);
      const mode = info.mode & 0o7777;
      if (info.isDirectory()) {
        entries.push({ path, type: "directory", mode });
        await walk(path);
      } else if (info.isSymbolicLink()) entries.push({ path, type: "symlink", target: await readlink(file) });
      else if (info.isFile()) {
        await using handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
        const hash = createHash("sha256");
        let size = 0;
        for await (const bytes of handle.createReadStream({ autoClose: false })) { signal.throwIfAborted(); hash.update(bytes); size += bytes.length; }
        entries.push({ path, type: "file", mode, size, sha256: hash.digest("hex") });
      } else throw new UsageError(`Cannot freeze special file ${file}.`);
    }
  };
  await walk("");
  return entries;
}

async function clearOutput(workspace: string, path: string) {
  let parent = workspace;
  const parts = path.split("/");
  for (const part of parts.slice(0, -1)) {
    parent = join(parent, part);
    const info = await present(parent);
    if (!info) return;
    if (!info.isDirectory()) throw new UsageError(`Declared output ${path} lies below ${part}, which is not a directory in the workspace.`);
  }
  const file = join(parent, parts.at(-1)!);
  const info = await present(file);
  if (info?.isDirectory()) throw new UsageError(`Declared output ${path} is a directory in the workspace. Declare files.`);
  if (info) await removeTree(file);
}

export interface FrozenStage {
  readonly workspace: string;
  readonly input: FrozenInput;
  readonly entries: readonly FrozenEntry[];
  readonly identity: SourceIdentity;
  discard(): Promise<void>;
}

export async function freezeWorkspace(home: string, project: string, options: {
  roots: readonly string[]; base: string | undefined; expect: readonly Expectation[]; outputs: readonly string[];
}, signal: AbortSignal): Promise<FrozenStage> {
  const { roots, base, expect, outputs } = options;
  if (base !== undefined && !roots.length) throw new UsageError("--base needs a Git workspace.");
  const scratch = await mkdtemp(join(await stagingDirectory(home, "frozen-check"), "check-"));
  const discard = () => removeTree(scratch);
  try {
    const workspace = join(scratch, "workspace");
    const before = roots.length ? await sourceIdentity(project, roots, base, []) : undefined;
    if (!roots.length) await copyDirectory(project, workspace, signal);
    else if (roots.length === 1 && roots[0] === ".") await importGitWorkspace([project], workspace, signal, base);
    else {
      await mkdir(workspace, { mode: 0o700 });
      for (const root of roots) await importGitWorkspace([join(project, root)], join(workspace, root), signal, base);
    }
    if (before) {
      const moved = compare(before, await sourceIdentity(project, roots, base, []));
      if (moved.status !== "verified") throw new UsageError(`The workspace changed while it was copied: ${moved.problems.join("; ")}.`);
    }
    for (const path of outputs) await clearOutput(workspace, path);
    signal.throwIfAborted();
    const entries = await stagedEntries(workspace, new Set(roots.map(root => root === "." ? ".git" : root + "/.git")), signal);
    const identity = await sourceIdentity(workspace, roots, base, expect);
    const digest = createHash("sha256");
    for (const entry of entries) digest.update(JSON.stringify(entry) + "\n");
    const input: FrozenInput = {
      kind: roots.length ? "git" : "directory", source: project, digest: digest.digest("hex"),
      files: entries.filter(entry => entry.type === "file").length,
      bytes: entries.reduce((sum, entry) => sum + (entry.type === "file" ? entry.size : 0), 0),
      roots: identity.roots.map(({ root, head, base, index }) => ({ root, head, ...(base && { base }), index })),
    };
    return { workspace, input, entries, identity, discard };
  } catch (error) {
    await discard();
    throw error;
  }
}

async function openOutput(workspace: string, path: string) {
  let file = workspace;
  const parts = path.split("/");
  for (const [index, part] of parts.entries()) {
    file = join(file, part);
    const info = await present(file);
    if (!info) return `${path} is missing after the check`;
    if (info.isSymbolicLink()) return `${path} is or lies below a symbolic link`;
    if (index < parts.length - 1 && !info.isDirectory()) return `${path} lies below a non-directory`;
    if (index === parts.length - 1 && !info.isFile()) return `${path} is not a regular file`;
  }
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  if ((await handle.stat()).isFile()) return handle;
  await handle.close();
  return `${path} is not a regular file`;
}

export async function publishOutputs(home: string, job: string, stage: Pick<FrozenStage, "workspace" | "input" | "entries">,
  outputs: readonly string[], signal: AbortSignal):
  Promise<{ artifacts: PublishedArtifacts; problems: [] } | { artifacts?: undefined; problems: string[] }> {
  const root = join(home, "artifacts");
  await privateDirectory(root);
  const building = await mkdtemp(join(root, ".publishing-"));
  try {
    const published: PublishedArtifacts["outputs"] = [], problems: string[] = [];
    for (const path of outputs) {
      signal.throwIfAborted();
      const opened = await openOutput(stage.workspace, path);
      if (typeof opened === "string") { problems.push(opened); continue; }
      await using handle = opened;
      const target = join(building, "files", path);
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await using out = await open(target, "wx", 0o600);
      const hash = createHash("sha256");
      let size = 0;
      for await (const bytes of handle.createReadStream({ autoClose: false })) {
        hash.update(bytes);
        size += bytes.length;
        signal.throwIfAborted();
        await out.writeFile(bytes);
      }
      await out.chmod((await handle.stat()).mode & 0o700 | 0o600);
      published.push({ path, sha256: hash.digest("hex"), size });
    }
    if (problems.length) {
      await removeTree(building);
      return { problems };
    }
    const directory = join(root, job);
    const manifest = join(directory, "manifest.json");
    await privateWrite(join(building, "manifest.json"),
      JSON.stringify({ format: 1, job, input: stage.input, outputs: published, entries: stage.entries }) + "\n", true);
    signal.throwIfAborted();
    await rename(building, directory);
    return { artifacts: { directory, manifest, input: stage.input.digest, outputs: published }, problems: [] };
  } catch (error) {
    await removeTree(building);
    throw error;
  }
}
