import { constants } from "node:fs";
import { chmod, copyFile, link, lstat, lutimes, mkdir, mkdtemp, opendir, readdir, readlink, realpath, rm, symlink, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";

/**
 * Copies a tree with its hard links, symbolic links, modes and times. One routine runs on every platform, because
 * `cp -a` keeps hard links on Linux and drops them on macOS. A file is cloned where the filesystem can, and copied
 * where it cannot, so the copy never shares bytes that a later write to the source could change.
 */
async function copyTree(source: string, destination: string, signal?: AbortSignal) {
  const linked = new Map<string, string>();
  const copy = async (from: string, to: string): Promise<void> => {
    signal?.throwIfAborted();
    const entry = await lstat(from, { bigint: true });
    const times = [Number(entry.atimeNs) / 1e9, Number(entry.mtimeNs) / 1e9] as const;
    const mode = Number(entry.mode & 0o7777n);
    if (entry.isSymbolicLink()) {
      await symlink(await readlink(from), to);
      await lutimes(to, ...times);
    } else if (entry.isDirectory()) {
      // A directory may be read-only, so it takes its own mode only after its entries exist.
      await mkdir(to, { mode: 0o700 });
      for await (const child of await opendir(from)) await copy(join(from, child.name), join(to, child.name));
      await chmod(to, mode);
      await utimes(to, ...times);
    } else if (entry.isFile()) {
      const identity = `${entry.dev}:${entry.ino}`;
      const first = entry.nlink > 1n ? linked.get(identity) : undefined;
      if (first !== undefined) {
        await link(first, to);
        return;
      }
      await copyFile(from, to, constants.COPYFILE_FICLONE);
      await chmod(to, mode);
      await utimes(to, ...times);
      if (entry.nlink > 1n) linked.set(identity, to);
    } else {
      throw new TypeError(`Cannot snapshot ${from}: an export snapshot holds files, directories and symbolic links`);
    }
  };
  await copy(source, destination);
}

async function permitRemoval(path: string): Promise<void> {
  if (!(await lstat(path).catch(() => undefined))?.isDirectory()) return;
  await chmod(path, 0o700);
  for (const entry of await readdir(path, { withFileTypes: true })) {
    if (entry.isDirectory()) await permitRemoval(join(path, entry.name));
  }
}

/** Copy independently of the live tree. Keep its links and modes inside a provider-owned directory. */
export async function copyExportSnapshot(source: string, reserve: (directory: string) => () => void, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (!(await lstat(source)).isDirectory() || source === parse(source).root) throw new TypeError("Export a workspace directory");
  const privateDir = await mkdtemp(join(await realpath(tmpdir()), "fabric-export-snapshot-"));
  const directory = join(privateDir, "tree");
  let unreserve: (() => void) | undefined;
  const close = async () => {
    try { await rm(privateDir, { recursive: true, force: true }); }
    catch {
      await permitRemoval(privateDir);
      await rm(privateDir, { recursive: true, force: true });
    }
    unreserve?.();
  };
  try {
    unreserve = reserve(privateDir);
    await copyTree(source, directory, signal);
    return { directory, close };
  } catch (error) {
    await close();
    throw error;
  }
}
