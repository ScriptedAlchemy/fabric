import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readAsset, remoteBase } from "./assets.mjs";

// native/manifest.json maps "<platform>-<arch>" to artifacts built for that
// host: { pager: { file, sha256, abi }, "rdma-link": { file, sha256 } }.
// Node addons also record process.versions.modules.
export const hostKey = () => `${process.platform}-${process.arch}`;
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

async function manifest(base) {
  try {
    return JSON.parse(new TextDecoder().decode(await readAsset("native/manifest.json", base)));
  } catch (error) {
    if (/ENOENT|HTTP 404/.test(error.message)) return {};
    throw error;
  }
}

function cacheDirectory() {
  return join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "unkernel-fabric");
}

async function privateDirectory(path) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await stat(path);
  if (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o077) {
    throw new Error(`Native cache ${path} must be an owner-only directory`);
  }
}

/**
 * Resolve a native artifact of this remote to a verified local path, or
 * return { reason } when the remote ships none for this host. A file: remote
 * is used in place. An HTTP remote is cached by digest in an owner-only directory.
 */
export async function resolveNative(name, { base, cache = cacheDirectory() } = {}) {
  const entry = (await manifest(base))[hostKey()]?.[name];
  if (!entry) return { reason: `The remote ships no ${name} for ${hostKey()}` };
  if (entry.abi !== undefined && entry.abi !== process.versions.modules) {
    return { reason: `${name} targets Node ABI ${entry.abi}; this host runs ${process.versions.modules}` };
  }
  const url = new URL(`native/${hostKey()}/${entry.file}`, remoteBase(base));
  if (url.protocol === "file:") {
    const path = fileURLToPath(url);
    if (sha256(await readFile(path)) !== entry.sha256) throw new Error(`${name} does not match its manifest digest`);
    return { path };
  }
  await privateDirectory(cache);
  const directory = join(cache, entry.sha256);
  await privateDirectory(directory);
  const path = join(directory, entry.file);
  const existing = await readFile(path).catch(() => null);
  if (existing && sha256(existing) === entry.sha256) return { path };
  const bytes = await readAsset(`native/${hostKey()}/${entry.file}`, base);
  if (sha256(bytes) !== entry.sha256) throw new Error(`Downloaded ${name} does not match its manifest digest`);
  const partial = `${path}.${process.pid}.partial`;
  await writeFile(partial, bytes, { mode: 0o700 });
  await chmod(partial, 0o700);
  await rename(partial, path);
  return { path };
}

const addons = new Map();

// process.dlopen loads an addon without a bundler-visible require().
export async function loadAddon(name, options) {
  const resolved = await resolveNative(name, options);
  if (!resolved.path) return resolved;
  if (!addons.has(resolved.path)) {
    const module = { exports: {} };
    process.dlopen(module, resolved.path);
    addons.set(resolved.path, module.exports);
  }
  return { path: resolved.path, exports: addons.get(resolved.path) };
}
