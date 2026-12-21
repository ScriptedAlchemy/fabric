import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseExportName } from "@fabric/contract";
import type { Mount } from "@fabric/contract";
import { fabricHome } from "@fabric/provider/provider-identity";
import { publishExport, withdrawExport } from "./share.ts";
import { UsageError } from "./usage.ts";

export function contains(parent: string, child: string) {
  const path = relative(parent, child);
  return !isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep);
}

export function directoriesOverlap(left: string, right: string) {
  return contains(left, right) || contains(right, left);
}

// The Fabric home and its caches may not exist yet. Resolve links in their existing parents.
export async function canonicalPath(path: string): Promise<string> {
  try { return await realpath(path); }
  catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT") || dirname(path) === path) throw error;
    return join(await canonicalPath(dirname(path)), basename(path));
  }
}

export async function projectDirectory(path: string, home = fabricHome()) {
  const directory = await realpath(path);
  if (!(await stat(directory)).isDirectory()) throw new UsageError("The project must be a directory.");
  const [user, state] = await Promise.all([canonicalPath(homedir()), canonicalPath(resolve(home))]);
  if (contains(directory, user) || directoriesOverlap(directory, state)) {
    throw new UsageError("Choose a project that does not contain your home directory and is separate from Fabric state, or pass --no-project.");
  }
  return directory;
}

export async function projectExport(home: string, { directory, providers, name: exportName, publicationId = randomUUID(),
  mode = "rw", at = "/workspace", signal }: {
  directory: string; providers: readonly string[]; name: string; publicationId?: string | undefined;
  mode?: Mount["mode"]; at?: Mount["at"]; signal?: AbortSignal;
}) {
  const name = parseExportName(exportName);
  if (!name.ok) throw new Error(name.error.message);
  const mount: Mount = { export: name.value, at, mode };
  const { response } = await publishExport(home, { directory, name: name.value, allow: providers, mode: mount.mode, ttlMs: 3_600_000 }, publicationId, signal);
  const closed = new Promise<void>(resolve => {
    if (response.destroyed) resolve();
    else response.once("close", resolve);
  });
  response.resume();
  return {
    mount,
    closed,
    async [Symbol.asyncDispose]() {
      try { await withdrawExport(home, name.value, publicationId); }
      finally { response.destroy(); }
    },
  };
}
