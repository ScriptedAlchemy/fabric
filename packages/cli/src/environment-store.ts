import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import { constants } from "node:fs";
import { chmod, copyFile, link, lstat, mkdir, mkdtemp, open, readdir, readlink, realpath, rename, rm, symlink, utimes } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { decodeJsonText } from "@fabric/contract";
import type { GuestNetwork } from "@fabric/contract";
import { wasmCpuStateRefusal, wasmGuestMaximumMiB } from "@fabric/contract/membership";
import { privateDirectory, privateRead, privateWrite } from "@fabric/provider/provider-identity";
import { parseNetworkOption, UsageError } from "./usage.ts";
import { directoriesOverlap, projectDirectory } from "./project.ts";
import { requirements } from "./requirements.ts";
import { parseCudaGrant, type CudaGrant } from "./environment-dispatch.ts";
import { parseForward, type PortForward } from "./environment-forward.ts";
import { parseTaskSource, type TaskSource } from "./environment-task.ts";

type Source = { kind: "live"; directory: string; dev: string; ino: string } |
  { kind: "git"; roots: string[]; base?: string };

export interface EnvironmentConfig {
  image?: string;
  /** An uncompressed root filesystem tar to boot from, instead of an image. */
  root?: string;
  /** Takes `fabric run` jobs whose root is this one, side by side in the standing guests. */
  jobs?: true;
  /** Host directories its jobs can read, for the Git directories of linked worktrees. */
  shares?: readonly string[];
  backend?: "wasm" | "native-vm";
  provider?: string;
  placement?: "fleet" | "span";
  members?: readonly string[];
  requires?: readonly string[];
  source?: Source;
  cpus?: number;
  memoryMiB?: number;
  idleTimeoutMs?: number;
  dispatch?: true;
  cuda?: CudaGrant;
  forwards?: readonly PortForward[];
  autoForward?: true;
  worktree?: string;
  pythonPath?: true;
  task?: TaskSource;
  cache?: true;
  network?: GuestNetwork;
}

export interface EnvironmentRecord extends EnvironmentConfig {
  id: string;
  name: string;
  kind: "environment" | "snapshot";
}

const validName = /^[a-z][a-z0-9-]{0,47}$/;

export function environmentName(value: unknown): string {
  if (typeof value !== "string" || !validName.test(value)) throw new UsageError("Use an environment or snapshot name of 1–48 lowercase letters, digits or hyphens, starting with a letter.");
  return value;
}

export function parseConfig(value: unknown): EnvironmentConfig {
  if (!value || typeof value !== "object") throw new Error("Invalid environment configuration.");
  const config: EnvironmentConfig = {};
  for (const key of ["autoForward", "pythonPath"] as const) {
    const flag: unknown = Reflect.get(value, key);
    if (flag === undefined) continue;
    if (flag !== true) throw new UsageError(`Invalid environment ${key} option.`);
    config[key] = true;
  }
  if ("dispatch" in value && value.dispatch !== undefined) {
    if (value.dispatch !== true) throw new UsageError("Invalid environment dispatch option.");
    config.dispatch = true;
  }
  if ("cuda" in value && value.cuda !== undefined) {
    if (!config.dispatch) throw new UsageError("--allow-cuda needs --allow-dispatch and --cuda-image.");
    config.cuda = parseCudaGrant(value.cuda);
  }
  if ("forwards" in value && value.forwards !== undefined) {
    if (!Array.isArray(value.forwards) || !value.forwards.length) throw new UsageError("Invalid environment port forwards.");
    const ports = new Set<number>();
    config.forwards = value.forwards.map(pair => {
      if (!pair || typeof pair.local !== "number" || typeof pair.guest !== "number" || Object.keys(pair).length !== 2) {
        throw new UsageError("Invalid environment port forward.");
      }
      if (ports.has(pair.local)) throw new UsageError("Each --forward needs a different local port.");
      ports.add(pair.local);
      return parseForward(`${pair.local}:${pair.guest}`);
    });
  }
  if ("cache" in value && value.cache !== undefined) {
    if (value.cache !== true) throw new UsageError("Invalid environment cache option.");
    config.cache = true;
  }
  if ("task" in value && value.task !== undefined) {
    if (config.dispatch) throw new UsageError("--from-task cannot grant dispatch.");
    config.task = parseTaskSource(value.task);
  }
  for (const key of ["image", "provider"] as const) {
    const v: unknown = Reflect.get(value, key);
    if (v === undefined) continue;
    if (typeof v !== "string" || !v || /[\s\0]/.test(v)) throw new UsageError(`Invalid environment ${key}.`);
    config[key] = v;
  }
  const root: unknown = Reflect.get(value, "root");
  if (root !== undefined) {
    if (typeof root !== "string" || !isAbsolute(root) || root.includes("\0") || config.image) throw new UsageError("Choose either --image or --root with an archive path.");
    config.root = root;
  }
  const jobs: unknown = Reflect.get(value, "jobs");
  const shares: unknown = Reflect.get(value, "shares");
  if (jobs !== undefined) {
    if (jobs !== true || !root || Reflect.get(value, "source") !== undefined) throw new UsageError("--jobs needs --root and no workspace source.");
    config.jobs = true;
  }
  if (shares !== undefined) {
    if (!config.jobs || !Array.isArray(shares) || !shares.length || shares.length > 8 || !shares.every(path => typeof path === "string" && isAbsolute(path))) {
      throw new UsageError("--share needs --jobs and one to eight directories.");
    }
    config.shares = shares;
  }
  if ("network" in value) config.network = parseNetworkOption(value.network);
  if ("placement" in value && value.placement !== undefined) {
    if (config.provider || (value.placement !== "fleet" && value.placement !== "span")) {
      throw new UsageError("Choose one of --on, --fleet or --span.");
    }
    config.placement = value.placement;
  }
  if ("members" in value && value.members !== undefined) {
    const names = value.members;
    if (config.placement !== "span" || !Array.isArray(names) || names.length < 2 ||
        !names.every(name => typeof name === "string" && name && !/[\s\0]/.test(name)) ||
        new Set(names).size !== names.length) {
      throw new UsageError("Use --span with at least two distinct --provider names, or omit --provider.");
    }
    config.members = names;
  }
  if ("source" in value && value.source !== undefined) {
    const s = value.source;
    if (!s || typeof s !== "object" || !("kind" in s)) throw new UsageError("Invalid workspace source.");
    if (s.kind === "live" && "directory" in s && typeof s.directory === "string" && isAbsolute(s.directory) &&
        "dev" in s && typeof s.dev === "string" && "ino" in s && typeof s.ino === "string") {
      config.source = { kind: "live", directory: s.directory, dev: s.dev, ino: s.ino };
    } else if (s.kind === "git" && "roots" in s && Array.isArray(s.roots) && s.roots.length &&
        s.roots.every(root => typeof root === "string" && root && !root.includes("/") && root !== ".." && root !== "*" && !root.includes("\0"))) {
      const base = "base" in s ? s.base : undefined;
      if (base !== undefined && (typeof base !== "string" || !base || base.startsWith("-") || /[\s\0]/.test(base))) {
        throw new UsageError("Use a branch or tag name for --base.");
      }
      config.source = { kind: "git", roots: s.roots, ...(base && { base }) };
    } else throw new UsageError("Invalid workspace source.");
  }
  if ("worktree" in value && value.worktree !== undefined) {
    if (config.source?.kind !== "git" || typeof value.worktree !== "string" || !/^[a-f0-9]{64}$/.test(value.worktree)) {
      throw new UsageError("Invalid development worktree identity.");
    }
    config.worktree = value.worktree;
  }
  const terms: unknown = Reflect.get(value, "requires");
  if (terms !== undefined) {
    if (!Array.isArray(terms) || !terms.every(term => typeof term === "string") || config.provider) {
      throw new UsageError("Use --requires with --span or --fleet, without --on.");
    }
    const needs = requirements(terms);
    if (needs.architecture === "amd64") throw new UsageError("Persistent native guests need ARM64. Use fabric on x64 for a one-shot job.");
    config.placement ??= "fleet";
    config.requires = needs.terms;
    if (needs.backend) config.backend = needs.backend;
  }
  const specified: unknown = Reflect.get(value, "backend");
  const backend = specified === undefined ? config.backend : specified;
  if (backend !== undefined) {
    if (backend !== "wasm" && backend !== "native-vm") throw new UsageError("Use --backend wasm or native-vm.");
    if (config.backend && config.backend !== backend) throw new UsageError("The selected backend conflicts with --requires.");
    if (backend === "wasm" && (config.image || config.root)) throw new UsageError("An environment with an image or a root needs the native-vm backend.");
    config.backend = backend;
  }
  for (const [key, minimum] of [["cpus", 1], ["memoryMiB", 64]] as const) {
    const v: unknown = Reflect.get(value, key);
    if (v === undefined) continue;
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < minimum) {
      throw new UsageError(`--${key === "cpus" ? "cpus" : "memory-mib"} needs a whole number of at least ${minimum}.`);
    }
    config[key] = v;
  }
  const idleTimeoutMs: unknown = Reflect.get(value, "idleTimeoutMs");
  if (idleTimeoutMs !== undefined) {
    if (typeof idleTimeoutMs !== "number" || !Number.isSafeInteger(idleTimeoutMs) ||
      idleTimeoutMs < 1 || idleTimeoutMs > 2_147_483_647) {
      throw new UsageError("--idle-timeout needs a positive duration in ms, s, m, or h, at most about 24.8 days.");
    }
    config.idleTimeoutMs = idleTimeoutMs;
  }
  return config;
}

// The export reports the submitting user's uid, which can differ from the guest's. Scope trust to the selected Git roots.
export function workspaceEnv({ source, pythonPath }: EnvironmentRecord, cache?: Record<string, string>): Record<string, string> {
  if (!source) return cache ?? {};
  const roots = source.kind === "git" ? source.roots : ["."];
  const env: Record<string, string> = { ...cache, GIT_CONFIG_COUNT: String(roots.length) };
  if (pythonPath) env.PYTHONPATH = "/workspace/.fabric-python";
  for (const [index, root] of roots.entries()) {
    env[`GIT_CONFIG_KEY_${index}`] = "safe.directory";
    env[`GIT_CONFIG_VALUE_${index}`] = root === "." ? "/workspace" : "/workspace/" + root;
  }
  return env;
}

function checkGuestSize(config: EnvironmentConfig) {
  if (config.backend !== "wasm") return;
  const memory = config.memoryMiB ?? wasmGuestMaximumMiB;
  if (memory > wasmGuestMaximumMiB) throw new UsageError(`A Wasm guest takes at most ${wasmGuestMaximumMiB} MiB. Use --backend native-vm for a larger guest.`);
  const refusal = wasmCpuStateRefusal(config.cpus ?? 1, memory);
  if (refusal) throw new UsageError(refusal);
}

/** The entry at path without following a final symlink, or undefined when there is none. */
export function present(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
}

async function privateFolder(path: string) {
  await privateDirectory(path);
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== process.getuid?.()) throw new Error(`Expected a private directory owned by this user at ${path}.`);
}

export async function registry(home: string) {
  await privateFolder(home);
  const directory = join(home, "environments");
  await privateFolder(directory);
  return directory;
}

export function entryPath(registry: string, name: string, kind: EnvironmentRecord["kind"] = "environment") {
  return join(registry, kind + "-" + environmentName(name));
}

export async function readRecord(path: string): Promise<EnvironmentRecord> {
  const name = basename(path).replace(/^(environment|snapshot)-/, "");
  const kind = basename(path).startsWith("environment-") ? "environment" : "snapshot";
  const dir = await lstat(path).catch(error => {
    if (error.code === "ENOENT") throw new UsageError(`No ${kind} named ${name}.`);
    throw error;
  });
  if (!dir.isDirectory() || dir.mode & 0o077) throw new Error(`Invalid Fabric ${kind} directory at ${path}.`);
  const decoded = decodeJsonText((await privateRead(join(path, "environment.json"))).toString());
  const value = decoded.ok ? decoded.value : undefined;
  if (!value || typeof value !== "object" || !("format" in value) || value.format !== 1 ||
    !("id" in value) || typeof value.id !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value.id) ||
    !("name" in value) || value.name !== name || !("kind" in value) || value.kind !== kind) throw new Error(`Invalid Fabric ${kind} record at ${path}.`);
  return { name: environmentName(name), kind, id: value.id, ...parseConfig(value) };
}

export function lock(path: string, timeout = 0, mode: "read" | "write" | "exclusive" = "write") {
  const db = new DatabaseSync(path, { timeout });
  try { db.exec(mode === "read" ? "BEGIN; SELECT count(*) FROM sqlite_master" : mode === "exclusive" ? "BEGIN EXCLUSIVE" : "BEGIN IMMEDIATE"); }
  catch (error) {
    db.close();
    if (error instanceof Error && "errcode" in error && (Number(error.errcode) & 255) === 5) return;
    throw error;
  }
  let closed = false;
  return { [Symbol.dispose]() { if (!closed) db.close(); closed = true; } };
}

export function requireLock(path: string, description: string) {
  const held = lock(path);
  if (!held) throw new Error(description);
  return held;
}

export async function catalogLock(directory: string, signal: AbortSignal) {
  for (;;) {
    signal.throwIfAborted();
    const held = lock(join(directory, "catalog.sqlite"));
    if (held) return held;
    await delay(50, undefined, { signal });
  }
}

export async function operationLock(directory: string, path: string, signal: AbortSignal) {
  for (;;) {
    {
      using catalog = await catalogLock(directory, signal);
      await readRecord(path);
      const held = lock(join(path, "operation.sqlite"));
      if (held) return held;
    }
    await delay(50, undefined, { signal });
  }
}

async function copyWorkspace(source: string, destination: string, signal: AbortSignal) {
  const files = new Map<string, string>();
  async function copy(from: string, to: string) {
    signal.throwIfAborted();
    const before = await lstat(from, { bigint: true });
    if (before.isSymbolicLink()) await symlink(await readlink(from), to);
    else if (before.isDirectory()) {
      await mkdir(to, { mode: 0o700 });
      for (const entry of await readdir(from)) await copy(join(from, entry), join(to, entry));
    } else if (before.isFile()) {
      const key = before.dev + ":" + before.ino;
      const other = files.get(key);
      if (other) await link(other, to);
      else {
        await copyFile(from, to, constants.COPYFILE_FICLONE);
        if (before.nlink > 1n) files.set(key, to);
      }
    } else throw new UsageError(`Cannot copy special file ${from} into an environment.`);
    if (!before.isSymbolicLink()) {
      await chmod(to, Number(before.mode & 0o7777n));
      await utimes(to, Number(before.atimeNs) / 1e9, Number(before.mtimeNs) / 1e9);
    }
    const after = await lstat(from, { bigint: true });
    if (before.ino !== after.ino || before.dev !== after.dev || before.ctimeNs !== after.ctimeNs) {
      throw new Error(`Source changed while copying ${from}. Retry with a quiescent workspace.`);
    }
  }
  await copy(source, destination);
}

export async function removeTree(path: string) {
  try { await rm(path, { recursive: true, force: true }); }
  catch (error) {
    if (!(error instanceof Error && "code" in error && ["EPERM", "EACCES"].includes(String(error.code)))) throw error;
    async function permit(folder: string) {
      if (!(await lstat(folder)).isDirectory()) return;
      await chmod(folder, 0o700);
      for (const entry of await readdir(folder, { withFileTypes: true })) if (entry.isDirectory()) await permit(join(folder, entry.name));
    }
    await permit(path);
    await rm(path, { recursive: true, force: true });
  }
}

async function discardStaging(path: string) {
  // Keep the ownership record until the potentially large workspace has gone.
  await removeTree(join(path, "workspace"));
  await removeTree(path);
}

export async function removeEntry(path: string, record: EnvironmentRecord) {
  using exclusive = lock(join(path, "checks.sqlite"), 0, "exclusive");
  if (!exclusive) throw new UsageError(`A check is still reading ${record.name}. Wait for it before removing the environment.`);
  // An interrupted removal must never leave a partly deleted workspace under a usable name.
  const staging = join(dirname(path), ".deleting-" + record.id);
  await rename(path, staging);
  await discardStaging(staging);
}

export async function createEntry(path: string, kind: EnvironmentRecord["kind"], config: EnvironmentConfig, signal: AbortSignal, from?: string | readonly string[]) {
  const name = environmentName(basename(path).slice(kind.length + 1));
  if (await present(path)) throw new UsageError(`${kind === "environment" ? "An environment" : "A snapshot"} named ${name} already exists.`);
  const record = { format: 1, id: randomUUID(), kind, name, ...parseConfig(config) };
  checkGuestSize(record);
  const staging = join(dirname(path), ".creating-" + record.id);
  await mkdir(staging, { mode: 0o700 });
  try {
    await privateWrite(join(staging, "environment.json"), JSON.stringify(record), true);
    const work = join(staging, "workspace");
    if (from && typeof from !== "string") {
      const { importGitWorkspace, worktreeIdentity } = await import("./git-workspace.ts");
      await importGitWorkspace(from, work, signal, record.source?.kind === "git" ? record.source.base : undefined);
      if (record.worktree && await worktreeIdentity(from[0]!, signal) !== record.worktree) {
        throw new UsageError("The development worktree changed during setup.");
      }
    } else if (from) {
      await copyWorkspace(from, work, signal);
    } else if (record.source?.kind !== "live") await mkdir(work, { mode: 0o700 });
    signal.throwIfAborted();
    await rename(staging, path);
    return record;
  } catch (error) {
    await discardStaging(staging);
    throw error;
  }
}

export async function reclaimStaging(directory: string) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^\.(creating|deleting)-[0-9a-f-]{36}$/.test(entry.name)) continue;
    const path = join(directory, entry.name);
    const data = await privateRead(join(path, "environment.json")).catch(() => undefined);
    if (!data) continue;
    const decoded = decodeJsonText(data.toString());
    if (!decoded.ok) continue;
    const value = decoded.value;
    if (value && typeof value === "object" && "format" in value && value.format === 1 &&
        "id" in value && value.id === entry.name.slice(10) &&
        "kind" in value && (value.kind === "environment" || value.kind === "snapshot") &&
        "name" in value && typeof value.name === "string" && validName.test(value.name)) await discardStaging(path);
  }
}

export async function entries(directory: string) {
  const paths = await readdir(directory);
  return Promise.all(paths.filter(p => /^(environment|snapshot)-/.test(p)).sort().map(p => readRecord(join(directory, p))));
}

export function safeWorkspacePath(path: string) {
  if (!path || path.includes("\0") || path.split("/").some(part => !part || part === "." || part === "..")) {
    throw new UsageError("Use a relative file path within /workspace.");
  }
  return path.split("/");
}

export async function liveSource(directory: string, root: string): Promise<Source> {
  const resolved = await projectDirectory(root);
  const info = await lstat(resolved, { bigint: true });
  for (const { name, source } of await entries(directory)) {
    if (source?.kind === "live" && (directoriesOverlap(source.directory, resolved) ||
        (source.dev === String(info.dev) && source.ino === String(info.ino)))) {
      throw new UsageError(`This directory overlaps live environment ${name}. Reuse it or choose an independent Git workspace.`);
    }
  }
  await checkLiveGit(resolved);
  return { kind: "live", directory: resolved, dev: String(info.dev), ino: String(info.ino) };
}

async function checkLiveGit(resolved: string) {
  const git = await present(join(resolved, ".git"));
  if (git && !git.isDirectory()) {
    throw new UsageError("This checkout uses an external Git directory. Use --git instead of --live to import its branch and local edits.");
  }
}

export async function workspaceDirectory(path: string) {
  const { source } = await readRecord(path);
  if (source?.kind === "live") {
    const info = await lstat(source.directory, { bigint: true });
    if (!info.isDirectory() || String(info.dev) !== source.dev || String(info.ino) !== source.ino ||
        await realpath(source.directory) !== source.directory || await projectDirectory(source.directory) !== source.directory) {
      throw new UsageError("The live project directory was replaced. Refusing to share it.");
    }
    await checkLiveGit(source.directory);
    return source.directory;
  }
  const workspace = join(path, "workspace");
  if (!(await present(workspace))?.isDirectory()) throw new Error(`Missing or invalid workspace at ${workspace}. Workspace symlinks are refused.`);
  return workspace;
}

export async function workspaceFile(root: string, path: string, writing: boolean) {
  const parts = safeWorkspacePath(path);
  let parent = root;
  for (const part of parts.slice(0, -1)) {
    parent = join(parent, part);
    const dir = await present(parent);
    if (dir?.isSymbolicLink()) throw new UsageError("Workspace file paths cannot cross a symlink.");
    if (!dir?.isDirectory()) throw new UsageError(`Choose an existing workspace directory for ${path}.`);
  }
  const file = join(parent, parts.at(-1)!);
  const exists = await present(file);
  if (!exists && !writing) throw new UsageError(`No workspace file named ${path}.`);
  if (exists && !exists.isFile()) throw new UsageError("Choose a regular workspace file.");
  return file;
}

export async function writeWorkspaceFile(root: string, id: string, name: string, input: Readable, signal: AbortSignal) {
  signal.throwIfAborted();
  const file = await workspaceFile(root, name, true);
  const previous = await present(file);
  // The per-environment lock owns this slot. Even a killed writer cannot expose partial input to a guest or snapshot.
  const temp = join(dirname(root), ".writing-" + id);
  await rm(temp, { force: true });
  try {
    {
      await using out = await open(temp, "wx", 0o600);
      using abort = addAbortListener(signal, () => { input.destroy(); });
      for await (const bytes of input) {
        signal.throwIfAborted();
        await out.writeFile(bytes);
      }
      if (previous) await out.chmod(previous.mode & 0o777);
    }
    signal.throwIfAborted();
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true });
    signal.throwIfAborted();
    throw error;
  }
}

export async function runtimeAddress(directory: string) {
  const path = join(directory, "session.sock");
  if (Buffer.byteLength(path) < 100) return { path, async [Symbol.asyncDispose]() {} };
  if (process.platform === "linux") {
    const folder = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY);
    return { path: `/proc/self/fd/${folder.fd}/session.sock`, [Symbol.asyncDispose]: () => folder.close() };
  }
  const alias = await mkdtemp("/tmp/fabric-env-");
  try {
    await symlink(directory, join(alias, "e"));
    return { path: join(alias, "e/session.sock"), [Symbol.asyncDispose]: () => rm(alias, { recursive: true, force: true }) };
  } catch (error) { await rm(alias, { recursive: true, force: true }); throw error; }
}
