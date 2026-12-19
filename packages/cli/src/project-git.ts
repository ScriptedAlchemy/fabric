import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, posix, relative, resolve, sep } from "node:path";
import { fabricHome } from "@fabric/provider/provider-identity";
import { canonicalPath, directoriesOverlap } from "./project.ts";
import { UsageError } from "./usage.ts";

/** A host directory Git needs outside the project, mounted read-only where Git looks for it from /workspace. */
export interface ProjectGitDirectory {
  host: string;
  guest: `/${string}`;
}

const workspace = "/workspace";
// A Git directory mounted at or under one of these would hide guest state or be hidden by it.
const occupied = ["/workspace", "/proc", "/sys", "/dev", "/run", "/span-local"];
// A Git directory mounted at or above one of these would hide the guest's own system.
const system = ["/bin", "/dev", "/etc", "/lib", "/proc", "/run", "/sbin", "/sys", "/tmp", "/usr", "/var", "/workspace", "/span-local"];
// A span shares these between its members, which hides a mount below them. /root is the stock guest's home.
const spanShared = ["/tmp", "/var/tmp", "/root"];

const guestPath = (from: string, path: string): `/${string}` => `/${posix.resolve(from, path).slice(1)}`;
const under = (parent: string, child: string) => child === parent || child.startsWith(parent === "/" ? "/" : parent + "/");

function within(parent: string, child: string) {
  const path = relative(parent, child);
  return !isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep);
}

async function gitFile(path: string) {
  try { return await readFile(path, "utf8"); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

function refuse(project: string, why: string): never {
  throw new UsageError(`${project} is a linked Git worktree whose ${why}. Use fabric dev for a private copy with its own Git directory, or pass --no-project.`);
}

/**
 * The directories a linked worktree or submodule names in its `.git` file, with the guest paths Git resolves them to
 * from /workspace: the worktree's Git directory and the repository's common directory. Mounted there read-only, Git in
 * the guest reads the same HEAD, index and objects as the host without any rewritten path. Undefined for a project
 * whose `.git` is not a file naming a linked worktree.
 */
export async function projectGitDirectories(project: string): Promise<ProjectGitDirectory[] | undefined> {
  const dotGit = resolve(project, ".git");
  const entry = await lstat(dotGit).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
  if (!entry?.isFile()) return undefined;
  const named = /^gitdir: (.+?)\r?\n?$/.exec((await gitFile(dotGit)) ?? "")?.[1];
  if (!named) refuse(project, ".git file does not name a Git directory");
  const gitdir = { guest: guestPath(workspace, named), host: resolve(project, named) };
  await realpath(gitdir.host).catch(() => refuse(project, `Git directory ${gitdir.host} cannot be read`));
  const common = (await gitFile(resolve(gitdir.host, "commondir")))?.replace(/\r?\n$/, "");
  // A submodule's Git directory has no commondir and names its working tree in core.worktree, which no mount fixes.
  if (!common) return undefined;
  const found: ProjectGitDirectory[] = [];
  for (const { guest, host } of [gitdir, { guest: guestPath(gitdir.guest, common), host: resolve(gitdir.host, common) }]) {
    const real = await realpath(host).catch(() => refuse(project, `Git directory ${host} cannot be read`));
    if (!(await stat(real)).isDirectory()) refuse(project, `Git directory ${host} is not a directory`);
    if (!found.some(other => other.guest === guest && other.host === real)) found.push({ guest, host: real });
  }

  // Git finds each directory by its path in the guest. One inside another mount, usually the worktree's Git directory
  // inside the common directory, must sit at the same place on both sides and needs no mount of its own.
  const inside = (outer: ProjectGitDirectory, inner: ProjectGitDirectory) => {
    if (!under(outer.guest, inner.guest)) return false;
    if (posix.relative(outer.guest, inner.guest) !== relative(outer.host, inner.host).split(sep).join("/")) {
      refuse(project, `Git directory ${inner.host} is not where its path names it inside ${outer.host}`);
    }
    return true;
  };
  const mounts = found.filter(directory => !inside({ guest: workspace, host: project }, directory) &&
    !found.some(other => other !== directory && inside(other, directory)));

  const [user, state] = await Promise.all([canonicalPath(homedir()), canonicalPath(resolve(fabricHome()))]);
  for (const { guest, host } of mounts) {
    if (guest.includes(",")) refuse(project, `Git directory path ${guest} contains a comma, which a guest mount cannot name`);
    if (occupied.some(path => under(path, guest)) || system.some(path => under(guest, path))) {
      refuse(project, `Git directory ${guest} overlaps a path the guest reserves`);
    }
    if (directoriesOverlap(host, project)) refuse(project, `Git directory ${host} overlaps the project`);
    if (within(host, user) || directoriesOverlap(host, state)) {
      refuse(project, `Git directory ${host} contains your home directory or overlaps Fabric state`);
    }
  }
  return mounts;
}

/** Refuse Git directories a run cannot mount beside its other mounts, before anything is shared. */
export function checkProjectGitPlacement(project: string, directories: readonly ProjectGitDirectory[], mountPaths: readonly string[], span: boolean) {
  for (const { guest } of directories) {
    const shared = span ? spanShared.find(path => under(path, guest)) : undefined;
    if (shared) refuse(project, `Git directory ${guest} is under ${shared}, which a span shares between its members`);
    const taken = mountPaths.find(path => under(path, guest) || under(guest, path));
    if (taken) refuse(project, `Git directory ${guest} overlaps the mount at ${taken}`);
  }
}

/** Trust the project and its Git directories in guest Git, which sees the files owned by another user. */
export function projectGitEnv(directories: readonly ProjectGitDirectory[], env: Readonly<Record<string, string>> = {}): Record<string, string> {
  const count = env.GIT_CONFIG_COUNT === undefined ? 0 : Number(env.GIT_CONFIG_COUNT);
  if (!Number.isSafeInteger(count) || count < 0) return { ...env };
  const roots = [workspace, ...directories.map(directory => directory.guest)];
  const result: Record<string, string> = { ...env, GIT_CONFIG_COUNT: String(count + roots.length) };
  for (const [index, root] of roots.entries()) {
    result[`GIT_CONFIG_KEY_${count + index}`] = "safe.directory";
    result[`GIT_CONFIG_VALUE_${count + index}`] = root;
  }
  return result;
}
