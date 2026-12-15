import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { parseExportName } from "@fabric/contract";
import type { Mount } from "@fabric/contract";
import { fabricHome } from "@fabric/provider/provider-identity";
import { publishExport, withdrawExport } from "./share.ts";
import { UsageError } from "./usage.ts";

function contains(parent: string, child: string) {
  const path = relative(parent, child);
  return !isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep);
}

export async function projectDirectory(path: string, home = fabricHome()) {
  const directory = await realpath(path);
  if (!(await stat(directory)).isDirectory()) throw new UsageError("The project must be a directory.");
  const state = await realpath(home).catch(() => resolve(home));
  if (contains(directory, homedir()) || contains(directory, state) || contains(state, directory)) {
    throw new UsageError("Choose a project directory separate from your home and Fabric state, or pass --no-project.");
  }
  return directory;
}

export async function projectExport(home: string, directory: string, providers: readonly string[], exportName = "project-" + randomUUID()) {
  const name = parseExportName(exportName);
  if (!name.ok) throw new Error(name.error.message);
  const mount: Mount = { export: name.value, at: "/workspace", mode: "rw" };
  const { response } = await publishExport(home, { directory, name: name.value, allow: providers, mode: mount.mode, ttlMs: 3600_000 });
  return {
    mount,
    async [Symbol.asyncDispose]() {
      try { await withdrawExport(home, mount.export); }
      finally { response.destroy(); }
    },
  };
}
