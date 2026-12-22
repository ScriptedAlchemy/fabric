import { spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { GitSource } from "@fabric/contract";
import { fixed, git, gitEnvironment } from "./git-workspace.ts";
import { UsageError } from "./usage.ts";

/** How many commits a machine tries to fetch besides the wanted one, and how many a pack builds on. */
const maxNear = 8, maxBases = 4;

/** The address a machine without any login can fetch from. A login in the given address stays here. */
export function publicAddress(address: string) {
  const ssh = /^(?:ssh:\/\/)?(?:[^@/:]+@)([^/:]+)(?::\d+\/|[:/])(.+)$/.exec(address);
  if (ssh && !address.startsWith("https:")) return `https://${ssh[1]}/${ssh[2]!.replace(/^\/+/, "")}`;
  let url;
  try { url = new URL(address); } catch { throw new UsageError("source.git needs the https or ssh address of a repository."); }
  if (url.protocol !== "https:") throw new UsageError("source.git needs the https or ssh address of a repository.");
  url.username = url.password = "";
  return url.href;
}

/**
 * Commits near the wanted one that the remote may have when it lacks the commit itself: its parents, as for a test merge,
 * and the last commits that this clone saw on a remote.
 */
export async function nearCommits({ repository, commit }: GitSource, signal: AbortSignal) {
  if (!repository) return [];
  const type = await git(repository, ["cat-file", "--batch-check=%(objecttype)"], signal, { input: commit + "\n" });
  if (type !== "commit\n") throw new UsageError(`${repository} does not have the commit ${commit}. Fetch it there first.`);
  const parents = (await git(repository, ["--no-replace-objects", "rev-list", "--parents", "--max-count=1", commit], signal)).trim().split(" ").slice(1);
  const seen = (await git(repository, ["--no-replace-objects", "rev-list", "--boundary", commit, "--not", "--remotes"], signal))
    .split("\n").filter(line => line.startsWith("-")).map(line => line.slice(1));
  return [...new Set([...parents, ...seen])].slice(0, maxNear);
}

/**
 * What a machine lacks, as a pack: the commit and those of its files that no commit in `have` holds. With history, also
 * the commits and trees behind it that are behind no commit in `history`, and the files to compare it with the base.
 */
export async function packCommit({ repository, commit, history }: GitSource, near: readonly string[],
  { have, history: past }: { have: readonly string[]; history: readonly string[] }, signal: AbortSignal) {
  if (!repository) throw new UsageError(`The machine cannot fetch ${commit} from the repository. Name a local clone that has it as source.repository.`);
  const commits = async (names: readonly string[]) => {
    if (!names.length) return [];
    const types = (await git(repository, ["cat-file", "--batch-check=%(objecttype)"], signal, { input: names.join("\n") + "\n" })).split("\n");
    return names.filter((_, index) => types[index] === "commit");
  };
  const bases = (await commits([...near.filter(name => have.includes(name)), ...have.filter(name => !near.includes(name))])).slice(0, maxBases);
  const needed = [commit], files = [commit];
  if (typeof history === "object") {
    needed.push(history.base);
    const merged = await git(repository, ["--no-replace-objects", "merge-base", "--all", history.base, commit], signal, { optional: true });
    files.push(history.base, ...merged.split("\n").slice(0, 1).filter(Boolean));
  }
  const list = (args: readonly string[]) => git(repository, ["--no-replace-objects", "rev-list", "--objects", ...args], signal);
  let objects = await list([...files.map(name => `${name}^{tree}`), ...bases.map(name => `^${name}^{tree}`)]);
  if (history) objects += await list(["--filter=blob:none", ...needed, ...(await commits(past)).map(name => `^${name}`)]);
  else objects = `${commit}\n${objects}`;
  const child = spawn("git", [...fixed, "--no-replace-objects", "pack-objects", "-q", "--stdout"],
    { cwd: repository, env: gitEnvironment(), signal, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (bytes: Buffer) => { stderr += bytes; });
  child.stdin.on("error", () => {});
  child.stdin.end(objects);
  const pack = new PassThrough();
  const exited = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", code => code === 0 ? resolve() : reject(new Error(`git pack-objects failed in ${repository}: ${stderr.trim() || `exit ${code}`}`)));
  });
  // The pack ends only once Git says it is whole.
  pipeline(child.stdout, async function* (chunks: AsyncIterable<Buffer>) { yield* chunks; await exited; }, pack).catch(() => {});
  exited.catch(error => pack.destroy(error));
  return pack;
}
