import { lstat, mkdir, mkdtemp, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { field } from "@fabric/contract/wire";
import { DiskBackingError, requireDisk } from "@fabric/guest/disk-backing";
import { UsageError } from "./usage.ts";

export function stagingPath(home: string, label: string) {
  if (!/^[a-z][a-z0-9-]*$/.test(label)) throw new TypeError(`Invalid staging label: ${JSON.stringify(label)}.`);
  return join(resolve(home), "staging", label);
}

async function nearestRealDirectory(path: string): Promise<{ directory: string; missing: string[] }> {
  const missing: string[] = [];
  let current = path;
  for (;;) {
    let real;
    try {
      real = await realpath(current);
      if (!(await lstat(real)).isDirectory()) throw new UsageError(`Fabric cannot stage files under ${path}: ${current} is not a directory.`);
    }
    catch (error) {
      const code = field(error, "code");
      if (!["ENOENT", "ENOTDIR", "EACCES"].includes(String(code)) || dirname(current) === current) throw error;
      missing.unshift(current.slice(dirname(current).length + 1));
      current = dirname(current);
      continue;
    }
    return { directory: real, missing };
  }
}

const homeHint = "Set FABRIC_HOME to a directory on a local disk.";

export async function requireStagingDisk(real: string, shown: string, hint: string) {
  try { await requireDisk(real, "Staged files"); }
  catch (error) {
    if (!(error instanceof DiskBackingError)) throw error;
    const { kind, why } = error.backing;
    throw new UsageError(`Fabric cannot stage files in ${shown}: ${kind === "memory" ? why : `nothing shows that they would reach a disk: ${why}`}. ` +
      hint, { cause: error });
  }
}

export async function stagingDirectory(home: string, label: string): Promise<string> {
  return diskDirectory(stagingPath(home, label), homeHint);
}

/** A new private directory in staging. Its name starts with this process's ID, so `fabric clean` can tell when its owner is gone. */
export async function stagingScratch(home: string, label: string) {
  return mkdtemp(join(await stagingDirectory(home, label), `${process.pid}-`));
}

/** Create `path` as a private directory on a disk and answer its real path. */
export async function diskDirectory(path: string, hint: string): Promise<string> {
  const { directory, missing } = await nearestRealDirectory(path);
  const staged = join(directory, ...missing);
  try {
    await requireStagingDisk(directory, staged, hint);
    await mkdir(staged, { recursive: true, mode: 0o700 });
    const leaf = await realpath(staged);
    await requireStagingDisk(leaf, staged, hint);
    return leaf;
  } catch (error) {
    if (field(error, "code") !== "EACCES") throw error;
    const blocked = field(error, "path") ?? staged;
    throw new UsageError(`Fabric cannot stage files under ${path}: Permission denied at ${String(blocked)}.`, { cause: error });
  }
}
