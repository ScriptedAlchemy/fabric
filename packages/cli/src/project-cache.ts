import { constants } from "node:fs";
import { lstat, mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import { field } from "@fabric/contract/wire";
import { nodeProject } from "./project-profile.ts";
import { UsageError } from "./usage.ts";

const directoryName = ".fabric-cache";

const tools = {
  COREPACK_HOME: "corepack",
  npm_config_cache: "npm",
  YARN_CACHE_FOLDER: "yarn",
  BUN_INSTALL_CACHE_DIR: "bun",
  TURBO_CACHE_DIR: "turbo",
  CARGO_HOME: "cargo",
  GOMODCACHE: "go/mod",
  GOCACHE: "go/build",
};

export async function projectCacheEnv(directory: string, platform: `linux/${string}`) {
  if (!/^linux(\/[a-z0-9_]+){1,2}$/.test(platform)) throw new Error(`Unsupported guest platform ${platform}.`);
  const root = `/workspace/${directoryName}/${platform.replaceAll("/", "-")}`;
  const env: Record<string, string> = {};
  for (const [name, path] of Object.entries(tools)) env[name] = `${root}/${path}`;
  const project = await nodeProject(directory);
  // npm warns about store-dir, so only a pnpm project gets it.
  if (project && (project.pinned ? project.pinned === "pnpm" : project.managers.has("pnpm"))) {
    env.npm_config_cache_dir = env.pnpm_config_cache_dir = `${root}/pnpm-cache`;
    env.npm_config_store_dir = env.pnpm_config_store_dir = `${root}/pnpm-store`;
  }
  return env;
}

export async function ensureProjectCache(directory: string) {
  const path = join(directory, directoryName);
  await mkdir(path, { mode: 0o700 }).catch(error => {
    if (field(error, "code") !== "EEXIST") throw error;
  });
  if (!(await lstat(path)).isDirectory()) throw new UsageError(`${directoryName} in the project must be a directory, not a link or file.`);
  for (const [name, text] of [
    [".gitignore", "*\n"],
    ["CACHEDIR.TAG", "Signature: 8a477f597d28d172789f06886806bc55\n# Fabric project tool caches. Safe to delete.\n"],
  ] as const) {
    const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
    const file = await open(join(path, name), flags, 0o600).catch(error => {
      if (field(error, "code") !== "EEXIST") throw error;
    });
    if (!file) continue;
    await using handle = file;
    await handle.writeFile(text);
  }
}
