import { isUtf8 } from "node:buffer";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";
import { decodeJsonText } from "@fabric/contract";
import { field, isRecord } from "@fabric/contract/wire";
import { UsageError } from "./usage.ts";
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

async function manifest(directory: string, name: string) {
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
  const parsed = decodeJsonText(buffer.toString("utf8", 0, bytesRead));
  if (!parsed.ok || !isRecord(parsed.value)) throw new UsageError(`${name} must contain a JSON object without duplicate keys.`);
  return parsed.value;
}

interface Config extends GuestSize {
  image?: string;
  prepare?: Command;
}

async function projectConfig(directory: string): Promise<Config> {
  const data = await manifest(directory, "fabric.json");
  if (!data) return {};
  const config: Config = {};
  for (const [key, value] of Object.entries(data)) {
    if (key === "image") {
      if (typeof value !== "string" || !value || /[\s\0]/.test(value)) throw new UsageError("fabric.json needs a valid image reference.");
      config.image = value;
    } else if (key === "cpus" || key === "memoryMiB") {
      const minimum = key === "cpus" ? 1 : 64;
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
        throw new UsageError(`fabric.json ${key} must be an integer of at least ${minimum}.`);
      }
      config[key] = value;
    } else if (key === "prepare") {
      if (!Array.isArray(value) || !value[0] || !value.every((arg): arg is string => typeof arg === "string" && !arg.includes("\0"))) {
        throw new UsageError("fabric.json prepare must be an array with a program and its arguments.");
      }
      config.prepare = [value[0], ...value.slice(1)];
    } else throw new UsageError(`Unknown fabric.json setting: ${key}.`);
  }
  return config;
}

async function dependencyCommand(directory: string, tool: string): Promise<Command | undefined> {
  const has = (file: string) => regular(join(directory, file));
  if (tool === "cargo" && await has("Cargo.toml")) return await has("Cargo.lock") ? ["cargo", "fetch", "--locked"] : ["cargo", "fetch"];
  if (tool === "go" && await has("go.mod")) return ["go", "mod", "download"];
  if (["python", "python3", "pip", "pip3"].includes(tool) && await has("requirements.txt")) {
    return ["python3", "-m", "pip", "install", "--target", "/workspace/.fabric-python", "-r", "requirements.txt"];
  }
  if (!["node", "npm", "yarn", "pnpm", "bun"].includes(tool)) return;
  const pkg = await manifest(directory, "package.json");
  if (!pkg) return;
  const pinned = typeof pkg.packageManager === "string" ? /^(npm|pnpm|yarn|bun)@/.exec(pkg.packageManager)?.[1] : undefined;
  const managers = new Set<string>();
  for (const [file, manager] of locks) if (await has(file)) managers.add(manager);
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

// Dependency downloads must outlive the disposable guest that ran prepare.
function dependencyPaths(tool: string): Record<string, string> | undefined {
  if (tool === "pnpm" || tool === "yarn" || tool === "corepack") return { COREPACK_HOME: "/workspace/.fabric-cache/corepack" };
  if (tool === "cargo") return { CARGO_HOME: "/workspace/.fabric-cache/cargo" };
  if (tool === "go") return { GOMODCACHE: "/workspace/.fabric-cache/go" };
  if (tool === "python" || tool === "python3") return { PYTHONPATH: "/workspace/.fabric-python" };
}

export async function resolveProjectProfile(directory: string, command: Command, action: "run" | "prepare", explicitRuntime: boolean) {
  const { image: configured, prepare: custom, ...size } = await projectConfig(directory);
  const selected = action === "prepare" ? custom ?? await dependencyCommand(directory, command[0]) : command;
  if (!selected) throw new UsageError(`No dependency manifest for ${command[0]}. Set prepare in fabric.json.`);
  const tool = selected[0];
  const inferred = !explicitRuntime && !configured;
  const image = explicitRuntime ? undefined : configured ?? images.get(tool);
  const argv: Command = inferred && (tool === "pnpm" || tool === "yarn") ? ["corepack", ...selected] : selected;
  const reason = configured && !explicitRuntime ? "Using the image in fabric.json." :
    image ? `${tool} selects ${image}.` : undefined;
  return { ...size, image, argv, reason, program: tool, env: inferred ? dependencyPaths(tool) : undefined };
}
