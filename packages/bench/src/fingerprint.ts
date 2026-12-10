import { createHash } from "node:crypto";
import { lstat, readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { hash } from "./derive.ts";

/** Content and permission identity, independent of the tree's absolute path and timestamps. */
export async function fingerprintDirectory(directory: string, include: (path: string) => boolean = () => true): Promise<string> {
  const digest = createHash("sha256");
  async function visit(relative: string): Promise<void> {
    const info = await lstat(join(directory, relative));
    digest.update(JSON.stringify([relative, "directory", info.mode & 0o7777]) + "\n");
    const entries = await readdir(join(directory, relative), { withFileTypes: true });
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const entry of entries) {
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      const absolute = join(directory, path);
      if (entry.isSymbolicLink()) throw new Error(`Cannot fingerprint a symbolic input: ${absolute}`);
      if (entry.isDirectory()) {
        await visit(path);
      } else if (include(path)) {
        if (!entry.isFile()) throw new Error(`Cannot fingerprint a non-regular input: ${absolute}`);
        const info = await lstat(absolute);
        digest.update(JSON.stringify([path, info.mode & 0o7777, hash(await readFile(absolute))]) + "\n");
      }
    }
  }
  await visit("");
  return digest.digest("hex");
}

async function packageManifest(directory: string): Promise<Buffer> {
  let current = directory;
  for (;;) {
    try { return await readFile(join(current, "package.json")); }
    catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
    }
    const parent = dirname(current);
    if (parent === current) throw new Error(`No package manifest above runtime directory ${directory}`);
    current = parent;
  }
}

/** The caller resolves its own declared packages, so this works with both source and packed exports. */
export async function fingerprintSpanRuntime(runner: URL, entries: Readonly<Record<string, string>>): Promise<string> {
  const runtimeFile = (path: string) => /\.(?:[cm]?[jt]s|json)$/.test(path) && !/\.d\.[cm]?ts$/.test(path);
  const packages = await Promise.all(Object.entries(entries).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(async ([name, entry]) => {
      const directory = dirname(fileURLToPath(entry));
      const [runtime, manifest] = await Promise.all([fingerprintDirectory(directory, runtimeFile), packageManifest(directory)]);
      return { name, runtime, manifest: hash(manifest) };
    }));
  return hash(JSON.stringify({ node: process.versions.node, runner: hash(await readFile(runner)), packages }));
}
