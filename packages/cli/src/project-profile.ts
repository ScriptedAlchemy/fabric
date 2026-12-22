import { isUtf8 } from "node:buffer";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";
import { decodeJsonText, parseProviderId } from "@fabric/contract";
import { membershipName } from "@fabric/contract/membership";
import { field, isRecord } from "@fabric/contract/wire";
import { fabricDeclarations } from "./fabric-file.ts";
import { UsageError } from "./usage.ts";
import { requirements } from "./requirements.ts";
import type { Command, GuestSize } from "./local.ts";

const images = new Map<string, string>();
for (const [image, tools] of [
  ["node:24-bookworm", ["node", "npm", "npx", "corepack", "pnpm", "yarn"]],
  ["oven/bun:1", ["bun"]],
  ["rust:1-bookworm", ["cargo", "rustc", "rustup"]],
  ["golang:1-bookworm", ["go", "gofmt"]],
  ["python:3.13-bookworm", ["python", "python3", "pip", "pip3"]],
  ["buildpack-deps:bookworm", ["make", "gcc", "g++", "cc"]],
] as const) {
  for (const tool of tools) images.set(tool, image);
}

const locks = new Map([
  ["package-lock.json", "npm"], ["npm-shrinkwrap.json", "npm"], ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"], ["bun.lock", "bun"], ["bun.lockb", "bun"],
]);

async function regular(path: string) {
  try { return (await lstat(path)).isFile(); }
  catch (error) {
    if (field(error, "code") !== "ENOENT") throw error;
    return false;
  }
}

export async function projectFile(directory: string, name: string) {
  const path = join(directory, name);
  const limit = 1024 * 1024;
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(error => {
      if (field(error, "code") !== "ENOENT") throw new UsageError(`Cannot open ${name}. Use a readable regular file.`);
    });
  if (!handle) return;
  await using file = handle;
  const info = await file.stat();
  if (!info.isFile() || info.size > limit) throw new UsageError(`${name} must be a regular file up to 1 MiB.`);
  const buffer = Buffer.alloc(info.size + 1);
  const { bytesRead } = await file.read(buffer);
  if (bytesRead !== info.size) throw new UsageError(`${name} changed while reading it. Try again.`);
  if (!isUtf8(buffer)) throw new UsageError(`${name} must contain UTF-8 text.`);
  return buffer.toString("utf8", 0, bytesRead);
}

/** The project's package.json, the manager it pins and the managers its lockfiles name. */
export async function nodeProject(directory: string) {
  const source = await projectFile(directory, "package.json");
  if (source === undefined) return;
  const parsed = decodeJsonText(source);
  if (!parsed.ok || !isRecord(parsed.value)) throw new UsageError("package.json must contain a JSON object without duplicate keys.");
  const pkg = parsed.value;
  const pinned = typeof pkg.packageManager === "string" ? /^(npm|pnpm|yarn|bun)@/.exec(pkg.packageManager)?.[1] : undefined;
  const managers = new Set<string>();
  for (const [file, manager] of locks) if (await regular(join(directory, file))) managers.add(manager);
  return { pkg, pinned, managers };
}

export type ProjectPlacement = "fleet" | "auto" | { on: string } | { span: string[] } | { requires: string[] };

function provider(value: unknown): string {
  const id = parseProviderId(value);
  if (id.ok) return id.value;
  try { return membershipName(value); }
  catch { throw new UsageError("fabric.ts placement needs a valid provider name or ID."); }
}

function projectPlacement(value: unknown): ProjectPlacement {
  if (value === "fleet" || value === "auto") return value;
  if (isRecord(value) && Object.keys(value).length === 1) {
    if (Object.hasOwn(value, "on")) return { on: provider(value.on) };
    if (Array.isArray(value.requires) && value.requires.every(item => typeof item === "string")) {
      return { requires: requirements(value.requires).terms };
    }
    if (Array.isArray(value.span)) {
      const members = value.span.map(provider);
      if (members.length < 2 || new Set(members).size !== members.length) {
        throw new UsageError("fabric.ts placement needs at least two distinct Span members.");
      }
      return { span: members };
    }
  }
  throw new UsageError('fabric.ts placement must be "fleet", "auto", { on: "NAME" }, { requires: ["arm"] } or { span: ["NAME", "NAME2"] }.');
}

export interface ProjectConfig extends GuestSize {
  image?: string;
  prepare?: Command;
  placement?: ProjectPlacement;
  cache?: true;
  /** Runs once for each root, script and set of file contents. Jobs start on what it changed. */
  setup?: { script: string; files: string[] };
}

function projectSetup(value: unknown): NonNullable<ProjectConfig["setup"]> {
  const inside = (path: unknown): path is string => typeof path === "string" && path !== "" && !path.includes("\0") &&
    !path.startsWith("/") && !path.split("/").some(part => part === ".." || part === "." || part === "");
  if (isRecord(value) && Object.keys(value).every(key => key === "script" || key === "files") && inside(value.script)) {
    const files = value.files ?? [];
    if (Array.isArray(files) && files.every(inside)) return { script: value.script, files };
  }
  throw new UsageError('fabric.ts setup must be { script: "ci/setup.sh", files: ["package-lock.json"] } with paths inside the project.');
}

export async function projectConfig(directory: string): Promise<ProjectConfig> {
  const source = await projectFile(directory, "fabric.ts");
  if (source === undefined) return {};
  const { project: data, task } = fabricDeclarations("fabric.ts", source);
  if (!data) {
    if (task) return {};
    throw new UsageError("fabric.ts needs an export const project or export const task declaration.");
  }
  const config: ProjectConfig = {};
  for (const [key, value] of Object.entries(data)) {
    if (key === "image") {
      if (typeof value !== "string" || !value || /[\s\0]/.test(value)) throw new UsageError("fabric.ts needs a valid image reference.");
      config.image = value;
    } else if (key === "placement") {
      config.placement = projectPlacement(value);
    } else if (key === "cpus" || key === "memoryMiB") {
      const minimum = key === "cpus" ? 1 : 64;
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
        throw new UsageError(`fabric.ts ${key} must be an integer of at least ${minimum}.`);
      }
      config[key] = value;
    } else if (key === "prepare") {
      if (!Array.isArray(value) || !value[0] || !value.every((arg): arg is string => typeof arg === "string" && !arg.includes("\0"))) {
        throw new UsageError("fabric.ts prepare must be an array with a program and its arguments.");
      }
      config.prepare = [value[0], ...value.slice(1)];
    } else if (key === "setup") {
      config.setup = projectSetup(value);
    } else if (key === "cache") {
      if (value !== true) throw new UsageError("fabric.ts cache must be true. Omit it to keep the default caches.");
      config.cache = true;
    } else throw new UsageError(`Unknown fabric.ts setting: ${key}.`);
  }
  return config;
}

const cargoFetch: Command = ["cargo", "fetch", "--locked"];
const goDownload: Command = ["go", "mod", "download"];
const pythonInstall: Command = ["python3", "-m", "pip", "install", "--target", "/workspace/.fabric-python", "-r", "requirements.txt"];

function nodeDependencyCommand({ pkg, pinned, managers }: NonNullable<Awaited<ReturnType<typeof nodeProject>>>, tool: string): Command {
  if (tool === "node" && !pinned && managers.size > 1) throw new UsageError("Multiple lockfiles. Name the package manager in fabric prepare.");
  const manager = tool === "node" ? pinned ?? [...managers][0] ?? "npm" : tool;
  const frozen = managers.has(manager);
  if (manager === "npm") return ["npm", frozen ? "ci" : "install"];
  if (manager === "yarn") {
    const classic = !pinned || typeof pkg.packageManager === "string" && pkg.packageManager.startsWith("yarn@1.");
    return frozen ? ["yarn", "install", classic ? "--frozen-lockfile" : "--immutable"] : ["yarn", "install"];
  }
  return frozen ? [manager, "install", "--frozen-lockfile"] : [manager, "install"];
}

async function dependencyCommand(directory: string, tool: string): Promise<Command | undefined> {
  const has = (file: string) => regular(join(directory, file));
  if (tool === "cargo" && await has("Cargo.toml")) return await has("Cargo.lock") ? [...cargoFetch] : ["cargo", "fetch"];
  if (tool === "go" && await has("go.mod")) return [...goDownload];
  if (["python", "python3", "pip", "pip3"].includes(tool) && await has("requirements.txt")) return [...pythonInstall];
  if (!["node", "npm", "yarn", "pnpm", "bun"].includes(tool)) return;
  const project = await nodeProject(directory);
  if (project) return nodeDependencyCommand(project, tool);
}

function projectArgv(command: Command, inferredImage: boolean): Command {
  return inferredImage && (command[0] === "pnpm" || command[0] === "yarn") ? ["corepack", ...command] : command;
}

export async function developmentProfile(directory: string, profile: ProjectConfig | undefined): Promise<{
  image?: string;
  prepare?: Command;
  tool?: string;
}> {
  const configured = profile?.image;
  const withTool = (tool: string, prepare?: Command) => {
    const image = configured ?? images.get(tool);
    return { tool, ...(image && { image }), ...(prepare && { prepare: projectArgv(prepare, image === images.get(tool)) }) };
  };
  if (profile?.prepare) return withTool(profile.prepare[0], profile.prepare);

  const node = await nodeProject(directory);
  if (node?.pinned) {
    const manager = node.pinned;
    return withTool(manager, node.managers.has(manager) ? nodeDependencyCommand(node, manager) : undefined);
  }

  const candidates: Command[] = [];
  const has = (file: string) => regular(join(directory, file));
  for (const [manifest, lockfile, command] of [
    ["pyproject.toml", "requirements.txt", pythonInstall],
    ["Cargo.toml", "Cargo.lock", cargoFetch],
    ["go.mod", "go.sum", goDownload],
  ] as const) {
    if (await has(manifest) && await has(lockfile)) candidates.push([...command]);
  }
  if (node && node.managers.size === 1) candidates.push(nodeDependencyCommand(node, "node"));
  if ((node?.managers.size ?? 0) <= 1 && candidates.length === 1) {
    const prepare = candidates[0]!;
    return withTool(prepare[0], prepare);
  }
  return configured ? { image: configured } : {};
}

// Dependency downloads must outlive the disposable guest that ran prepare.
function dependencyPaths(tool: string, cache?: true): Record<string, string> | undefined {
  if (tool === "python" || tool === "python3") return { PYTHONPATH: "/workspace/.fabric-python" };
  if (cache) return;
  if (tool === "pnpm" || tool === "yarn" || tool === "corepack") return { COREPACK_HOME: "/workspace/.fabric-cache/corepack" };
  if (tool === "cargo") return { CARGO_HOME: "/workspace/.fabric-cache/cargo" };
  if (tool === "go") return { GOMODCACHE: "/workspace/.fabric-cache/go" };
}

export async function resolveProjectProfile(directory: string, command: Command, action: "run" | "prepare", explicitRuntime: boolean) {
  const { image: configured, prepare: custom, ...settings } = await projectConfig(directory);
  const selected = action === "prepare" ? custom ?? await dependencyCommand(directory, command[0]) : command;
  if (!selected) throw new UsageError(`No dependency manifest for ${command[0]}. Set prepare in fabric.ts.`);
  const tool = selected[0];
  const inferred = !explicitRuntime && !configured;
  const image = explicitRuntime ? undefined : configured ?? images.get(tool);
  const argv = projectArgv(selected, inferred);
  const reason = configured && !explicitRuntime ? "Using the image in fabric.ts." :
    image ? `${tool} selects ${image}.` : undefined;
  return { ...settings, image, argv, reason, program: tool, env: inferred ? dependencyPaths(tool, settings.cache) : undefined };
}
