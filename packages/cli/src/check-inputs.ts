import { isUtf8 } from "node:buffer";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, lstatSync, readlinkSync } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { safeWorkspacePath, workspaceFile } from "./environment-store.ts";
import { UsageError } from "./usage.ts";

export interface RootIdentity { root: string; head: string; base?: string; index: string; tree: string }
export interface ArtifactIdentity { path: string; expected: string; actual: string | null }
export interface SourceIdentity { roots: RootIdentity[]; artifacts: ArtifactIdentity[] }
export type FrozenEntry =
  | { path: string; type: "directory"; mode: number }
  | { path: string; type: "file"; mode: number; size: number; sha256: string }
  | { path: string; type: "symlink"; target: string };
export interface FrozenInput {
  kind: "git" | "directory";
  source: string;
  digest: string;
  files: number;
  bytes: number;
  roots: Omit<RootIdentity, "tree">[];
}
export interface PublishedArtifacts { directory: string; manifest: string; input: string; outputs: { path: string; sha256: string; size: number }[] }
export type CheckVerification =
  | { status: "verified" | "stale"; before: SourceIdentity; after?: SourceIdentity; problems: string[]; frozen?: FrozenInput; artifacts?: PublishedArtifacts }
  | { status: "incomplete"; before?: SourceIdentity; problems: string[]; frozen?: FrozenInput };
export interface Expectation { path: string; sha256: string }

const run = promisify(execFile);

export function parseExpectation(value: string): Expectation {
  const at = value.lastIndexOf("=");
  const path = value.slice(0, at), sha256 = value.slice(at + 1).toLowerCase();
  if (at < 1 || !/^[0-9a-f]{64}$/.test(sha256)) throw new UsageError(`--expect takes PATH=SHA256, not ${value}.`);
  try { safeWorkspacePath(path); }
  catch { throw new UsageError("--expect needs a relative file path inside the workspace."); }
  return { path, sha256 };
}

// Read-only plumbing only: no status, diff or checkout, so no filter, hook or fsmonitor runs on the host.
async function git(root: string, args: string[]) {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) if (!key.startsWith("GIT_")) env[key] = value;
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" });
  const { stdout } = await run("git", ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", `safe.directory=${root}`,
    `--git-dir=${join(root, ".git")}`, ...args], { cwd: root, env, encoding: "buffer", maxBuffer: 1 << 30 });
  return stdout;
}

async function gitOid(root: string, spec: string) {
  try { return (await git(root, ["rev-parse", "--verify", "--quiet", "--end-of-options", spec])).toString().trim() || undefined; }
  catch { return undefined; }
}

// Use Git's path set so ignored trees stay out of the scan. Never descend through a replaced directory.
async function treeDigest(directory: string) {
  const listing = await git(directory, [`--work-tree=${directory}`, "ls-files", "-z", "-c", "-o", "--exclude-standard"]);
  if (!isUtf8(listing)) throw new UsageError("Git check paths must be UTF-8.");
  const paths = [...new Set(listing.toString().split("\0").filter(Boolean))].sort();
  const parents = new Map<string, boolean>();
  const plainDirectory = (relative: string): boolean => {
    let known = parents.get(relative);
    if (known === undefined) {
      const slash = relative.lastIndexOf("/");
      known = (slash < 0 || plainDirectory(relative.slice(0, slash))) &&
        !!lstatSync(join(directory, relative), { throwIfNoEntry: false })?.isDirectory();
      parents.set(relative, known);
    }
    return known;
  };
  const hash = createHash("sha256");
  for (const path of paths) {
    const slash = path.lastIndexOf("/");
    if (slash >= 0 && !plainDirectory(path.slice(0, slash))) { hash.update(JSON.stringify([path, "unreachable"]) + "\n"); continue; }
    const info = lstatSync(join(directory, path), { bigint: true, throwIfNoEntry: false });
    if (!info) { hash.update(JSON.stringify([path, "absent"]) + "\n"); continue; }
    const link = info.isSymbolicLink() ? readlinkSync(join(directory, path)) : "";
    hash.update(JSON.stringify([path, String(info.mode), String(info.size), String(info.mtimeNs), String(info.ctimeNs), link]) + "\n");
  }
  return hash.digest("hex");
}

async function rootIdentity(project: string, root: string, base: string | undefined): Promise<RootIdentity> {
  const directory = root === "." ? project : join(project, root);
  const dot = await lstat(join(directory, ".git")).catch(() => undefined);
  const top = await lstat(directory).catch(() => undefined);
  if (!top?.isDirectory() || top.isSymbolicLink() || !dot?.isDirectory()) throw new UsageError(`Missing Git directory in ${root}.`);
  let head = await gitOid(directory, "HEAD^{commit}");
  if (!head) {
    const branch = (await git(directory, ["symbolic-ref", "-q", "HEAD"]).catch(() => Buffer.alloc(0))).toString().trim();
    if (!branch || base !== undefined || await gitOid(directory, branch)) throw new UsageError(`Cannot resolve HEAD in ${root}.`);
    head = "unborn " + branch;
  }
  const baseOid = base === undefined ? undefined : await gitOid(directory, base + "^{commit}");
  if (base !== undefined && !baseOid) throw new UsageError(`${root} has no commit ${base}.`);
  const index = createHash("sha256").update(await git(directory, ["ls-files", "--stage", "-z"])).digest("hex");
  return { root, head, ...(baseOid && { base: baseOid }), index, tree: await treeDigest(directory) };
}

async function artifactIdentity(project: string, { path, sha256 }: Expectation): Promise<ArtifactIdentity> {
  const file = await workspaceFile(project, path, true);
  try {
    await using handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!(await handle.stat()).isFile()) throw new UsageError(`--expect needs a regular file: ${path}.`);
    const hash = createHash("sha256");
    for await (const bytes of handle.createReadStream({ autoClose: false })) hash.update(bytes);
    return { path, expected: sha256, actual: hash.digest("hex") };
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    return { path, expected: sha256, actual: null };
  }
}

export async function sourceIdentity(project: string, roots: readonly string[], base: string | undefined,
  expect: readonly Expectation[]): Promise<SourceIdentity> {
  const read = [];
  for (const root of roots) read.push(await rootIdentity(project, root, base));
  const artifacts = [];
  for (const item of expect) artifacts.push(await artifactIdentity(project, item));
  return { roots: read, artifacts };
}

function artifactProblems({ artifacts }: SourceIdentity, when: string) {
  return artifacts.filter(item => item.actual !== item.expected).map(item => item.actual === null
    ? `${item.path} is missing ${when}`
    : `${item.path} is stale ${when}: sha256 ${item.actual}, expected ${item.expected}`);
}

export function preflight(before: SourceIdentity): CheckVerification | undefined {
  const problems = artifactProblems(before, "before the check");
  return problems.length ? { status: "stale", before, problems } : undefined;
}

export function compare(before: SourceIdentity, after: SourceIdentity | Error): CheckVerification {
  if (after instanceof Error) return { status: "incomplete", before, problems: [`cannot read the workspace after the check: ${after.message}`] };
  const problems = [];
  for (const [index, now] of after.roots.entries()) {
    const was = before.roots[index]!;
    if (now.head !== was.head) problems.push(`${was.root} HEAD moved from ${was.head} to ${now.head}`);
    if (now.base !== was.base) problems.push(`${was.root} base moved from ${was.base} to ${now.base}`);
    if (now.index !== was.index) problems.push(`${was.root} index changed`);
    if (now.tree !== was.tree) problems.push(`${was.root} working tree changed`);
  }
  problems.push(...artifactProblems(after, "after the check"));
  return { status: problems.length ? "stale" : "verified", before, after, problems };
}

export function verificationReport(name: string, { status, problems }: CheckVerification) {
  return `Check ${name} is ${status}. ${problems.join("\n")}`;
}
