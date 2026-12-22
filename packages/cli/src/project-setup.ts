import { copyFile, glob, lstat, mkdir } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import type { ProjectConfig } from "./project-profile.ts";
import { UsageError } from "./usage.ts";

/** A project's setup with its patterns resolved to the files they match now. */
export interface ProjectSetup {
  readonly project: string;
  readonly script: string;
  readonly files: readonly string[];
}

/** Installed packages have manifests too, and belong to no project's setup. */
const installed = new Set(["node_modules", ".git"]);

export async function findSetup(project: string, { script, files: patterns }: NonNullable<ProjectConfig["setup"]>): Promise<ProjectSetup> {
  const files = new Set<string>();
  for (const pattern of patterns) {
    let found = false;
    for await (const entry of glob(pattern, { cwd: project, withFileTypes: true, exclude: entry => installed.has(entry.name) })) {
      if (!entry.isFile()) continue;
      files.add(join(entry.parentPath, entry.name).slice(project.length + 1).split(sep).join("/"));
      found = true;
    }
    if (!found) throw new UsageError(`fabric.ts setup names ${pattern}, and no file in the project matches it.`);
  }
  files.delete(script);
  const info = await lstat(join(project, script)).catch(() => undefined);
  if (!info?.isFile()) throw new UsageError(`fabric.ts setup names the script ${script}, which is not a file in the project.`);
  return { project, script, files: [...files].sort() };
}

/** Copy the setup's files, with their modes, to where the guest reads them. */
export async function stageSetup({ project, script, files }: ProjectSetup, directory: string) {
  for (const file of [script, ...files]) {
    const target = join(directory, file);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await copyFile(join(project, file), target);
  }
}
