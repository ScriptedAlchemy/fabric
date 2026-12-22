import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { field } from "@fabric/contract/wire";

/** Records a path this user may not read. A path that is gone counts for nothing, and any other error is thrown. */
export function skippedPath(error: unknown, path: string, unreadable: Set<string>) {
  const code = field(error, "code");
  if (code === "ENOENT" || code === "ENOTDIR") return;
  if (code !== "EACCES" && code !== "EPERM") throw error;
  unreadable.add(path);
}

/** What `read` gives, or undefined for a path that is gone or that this user may not read. */
export async function ifReadable<T>(path: string, unreadable: Set<string>, read: Promise<T>) {
  return read.catch(error => { skippedPath(error, path, unreadable); });
}

/** The bytes that removing `path` gives back. A file with a hard link elsewhere keeps its blocks. */
export async function freedBytes(path: string, unreadable: Set<string>) {
  const files = new Map<string, { bytes: number; elsewhere: bigint }>();
  const walk = async (entry: string): Promise<void> => {
    const info = await ifReadable(entry, unreadable, lstat(entry, { bigint: true }));
    if (!info) return;
    const key = `${info.dev}:${info.ino}`;
    // A directory's own links are its children.
    const file = files.get(key) ?? { bytes: Number(info.blocks) * 512, elsewhere: info.isDirectory() ? 1n : info.nlink };
    file.elsewhere--;
    files.set(key, file);
    if (info.isDirectory()) for (const name of await ifReadable(entry, unreadable, readdir(entry)) ?? []) await walk(join(entry, name));
  };
  await walk(path);
  return [...files.values()].reduce((sum, file) => sum + (file.elsewhere ? 0 : file.bytes), 0);
}

/** Allocated bytes under `path`, with each inode counted once across calls that share `seen`. */
export async function diskUsage(
  path: string,
  seen: Set<string>,
  unreadable: Set<string>,
  onDirectChild?: (name: string, bytes: number) => void,
): Promise<number> {
  let bytes = 0;
  try {
    const info = await lstat(path, { bigint: true });
    const key = `${info.dev}:${info.ino}`;
    if (seen.has(key)) return 0;
    seen.add(key);
    bytes = Number(info.blocks) * 512;
    if (info.isDirectory()) {
      for (const name of await readdir(path)) {
        const child = join(path, name);
        const childBytes = await diskUsage(child, seen, unreadable);
        onDirectChild?.(name, childBytes);
        bytes += childBytes;
      }
    }
  } catch (error) { skippedPath(error, path, unreadable); }
  return bytes;
}
