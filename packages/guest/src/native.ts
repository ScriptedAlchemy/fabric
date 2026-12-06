import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readAsset, remoteBase } from "./assets.ts";
import { field, isRecord } from "@fabric/contract/wire";

interface NativeOptions {
  base?: string | URL | undefined;
  cache?: string;
  signal?: AbortSignal | undefined;
}

interface Artifact {
  file: string;
  sha256: string;
  abi?: string;
}

type NativeResolution = { path: string; reason?: never } | { path?: never; reason: string };

function nativeEntry(value: unknown, name: string): Artifact | undefined {
  const target = field(value, hostKey());
  const entry = field(target, name);
  if (entry == null) return;
  if (!isRecord(entry) || typeof entry.file !== "string" || !entry.file || /[/\\\0]/.test(entry.file) ||
      entry.file === "." || entry.file === ".." || typeof entry.sha256 !== "string" || !/^[\da-f]{64}$/.test(entry.sha256) ||
      (entry.abi !== undefined && typeof entry.abi !== "string")) throw new TypeError(`Invalid native manifest entry for ${name}`);
  return { file: entry.file, sha256: entry.sha256, ...(entry.abi !== undefined && { abi: entry.abi }) };
}

// native/manifest.json maps "<platform>-<arch>" to artifacts built for that
// host: { "unkernel-vz": { file, sha256 } }.
// Node addons also record process.versions.modules.
export const hostKey = () => `${process.platform}-${process.arch}`;
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

async function manifest(base?: string | URL, signal?: AbortSignal): Promise<unknown> {
  try {
    return JSON.parse(new TextDecoder().decode(await readAsset("native/manifest.json", base, signal)));
  } catch (error) {
    if (/ENOENT|HTTP 404/.test(String(field(error, "message")))) return {};
    throw error;
  }
}

function cacheDirectory() {
  return join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "unkernel-fabric");
}

async function privateDirectory(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await stat(path);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || info.mode & 0o077) {
    throw new Error(`Native cache ${path} must be an owner-only directory`);
  }
}

/**
 * Resolve a native artifact of this remote to a verified local path, or
 * return { reason } when the remote ships none for this host. A file: remote
 * is used in place. An HTTP remote is cached by digest in an owner-only directory.
 */
export async function resolveNative(name: string, { base, cache = cacheDirectory(), signal }: NativeOptions = {}): Promise<NativeResolution> {
  signal?.throwIfAborted();
  try {
    const entry = nativeEntry(await manifest(base, signal), name);
    signal?.throwIfAborted();
    if (!entry) return { reason: `The remote ships no ${name} for ${hostKey()}` };
    if (entry.abi !== undefined && entry.abi !== process.versions.modules) {
      return { reason: `${name} targets Node ABI ${entry.abi}; this host runs ${process.versions.modules}` };
    }
    const asset = `native/${hostKey()}/${encodeURIComponent(entry.file)}`;
    const url = new URL(asset, remoteBase(base));
    if (url.protocol === "file:") {
      const path = fileURLToPath(url);
      const bytes = await readFile(path, { signal });
      signal?.throwIfAborted();
      if (sha256(bytes) !== entry.sha256) throw new Error(`${name} does not match its manifest digest`);
      return { path };
    }
    await privateDirectory(cache);
    signal?.throwIfAborted();
    const directory = join(cache, entry.sha256);
    await privateDirectory(directory);
    signal?.throwIfAborted();
    const path = join(directory, entry.file);
    const existing = await readFile(path, { signal }).catch(error => { if (field(error, "code") !== "ENOENT") throw error; return null; });
    signal?.throwIfAborted();
    if (existing && sha256(existing) === entry.sha256) return { path };
    const bytes = await readAsset(asset, base, signal);
    signal?.throwIfAborted();
    if (sha256(bytes) !== entry.sha256) throw new Error(`Downloaded ${name} does not match its manifest digest`);
    // Callers share only verified files. Cancelling an acquisition owns
    // neither another caller's request nor its temporary or cached artifact.
    const partial = `${path}.${randomUUID()}.partial`;
    try {
      await writeFile(partial, bytes, { mode: 0o700, flag: "wx", signal });
      await chmod(partial, 0o700);
      signal?.throwIfAborted();
      await rename(partial, path);
    } finally {
      await rm(partial, { force: true });
    }
    signal?.throwIfAborted();
    return { path };
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  }
}

const addons = new Map<string, unknown>();

// process.dlopen loads an addon without a bundler-visible require().
export async function loadAddon(name: string, options?: NativeOptions) {
  const resolved = await resolveNative(name, options);
  options?.signal?.throwIfAborted();
  if (!resolved.path) return resolved;
  if (!addons.has(resolved.path)) {
    const module: { exports: unknown } = { exports: {} };
    process.dlopen(module, resolved.path);
    addons.set(resolved.path, module.exports);
  }
  return { path: resolved.path, exports: addons.get(resolved.path) };
}

