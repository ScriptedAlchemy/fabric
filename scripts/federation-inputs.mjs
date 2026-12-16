import { createHash } from "node:crypto";
import { existsSync, globSync, lstatSync, readFileSync, readdirSync, readlinkSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const checkoutRoot = fileURLToPath(new URL("../", import.meta.url));
export const configuredFederationDirectory = (await buildEnvironment(checkoutRoot)).UNKERNEL_BUILD_DIR;
export const federationDirectory = resolve(checkoutRoot, configuredFederationDirectory ?? "dist");
export const federationStamp = ".fabric-inputs";
const outputs = ["node/mf-manifest.json", "web/mf-manifest.json", "client/index.html"];

export async function buildEnvironment(root = checkoutRoot) {
  const env = { ...process.env, NODE_ENV: process.env.NODE_ENV || "production" };
  const mode = env.NODE_ENV;
  if ([".env", ".env.local", `.env.${mode}`, `.env.${mode}.local`].some(file => existsSync(join(root, file)))) {
    const { loadEnv } = await import("@rsbuild/core");
    loadEnv({ cwd: root, mode, processEnv: env });
  }
  return env;
}

export function resolveBuildPaths(root, env) {
  return {
    directory: resolve(root, env.UNKERNEL_BUILD_DIR ?? "dist"),
    kernelFile: resolve(root, env.UNKERNEL_KERNEL_FILE ?? "build/unkernel.wasm"),
  };
}

export async function buildConfiguration(root = checkoutRoot) {
  const env = await buildEnvironment(root);
  return { env, ...resolveBuildPaths(root, env) };
}

export async function federationInputs(root = checkoutRoot) {
  const env = await buildEnvironment(root);
  const { directory } = resolveBuildPaths(root, env);
  const { UNKERNEL_KERNEL_FILE, UNKERNEL_STATE_FILE, UNKERNEL_STARTUP_FILE } = env;
  const inputs = [
    "package.json", "package-lock.json", "rsbuild.config.mjs",
    "scripts/build-federation.mjs", "scripts/federation-inputs.mjs", "scripts/build-sdk.mjs", "scripts/production-shared.mjs",
    ...globSync(["tsconfig*.json", "packages/*/src", "packages/*/package.json"], { cwd: root }),
    "packages/guest/vendor", "third_party/unkernel/js", "third_party/unkernel/package.json",
    "third_party/unkernel/build.config.ts", "third_party/unkernel/tsconfig.json",
    "node_modules/unkernel/package.json", "node_modules/unkernel/dist",
    UNKERNEL_KERNEL_FILE ?? "build/unkernel.wasm",
    ...(UNKERNEL_KERNEL_FILE ? [] : ["build/unkernel-memory64.wasm"]),
    ...[UNKERNEL_STATE_FILE, UNKERNEL_STARTUP_FILE].filter(Boolean),
  ];
  const hash = createHash("sha256");
  const settings = ["NODE_ENV", "UNKERNEL_REMOTE_NAME", "UNKERNEL_KERNEL_FILE", "UNKERNEL_STATE_FILE", "UNKERNEL_STARTUP_FILE",
    ...Object.keys(env).filter(name => name.startsWith("PUBLIC_")).sort()];
  hash.update(JSON.stringify(settings.map(name => [name, env[name] ?? null])));
  function add(path) {
    const file = resolve(root, path);
    const entry = lstatSync(file);
    const link = entry.isSymbolicLink();
    if (link) {
      hash.update(JSON.stringify([path, readlinkSync(file)]));
      if (!existsSync(file)) return;
    }
    const info = link ? statSync(file) : entry;
    if (info.isDirectory()) {
      for (const child of readdirSync(file).sort()) add(join(path, child));
    } else {
      const bytes = readFileSync(file);
      hash.update(JSON.stringify([path, bytes.length])).update(bytes);
    }
  }
  for (const path of inputs.sort()) add(path);
  return { digest: hash.digest("hex"), directory };
}

export async function federationStatus(directory = federationDirectory) {
  const present = outputs.filter(file => existsSync(join(directory, file)));
  if (present.length === 0) return "missing";
  const stamp = join(directory, federationStamp);
  if (present.length !== outputs.length || !existsSync(stamp)) return "stale";
  try {
    const actual = readFileSync(stamp, "utf8").trim();
    return actual === (await federationInputs()).digest ? "current" : "stale";
  } catch (error) {
    if (error.code === "ENOENT") return "stale";
    throw error;
  }
}
