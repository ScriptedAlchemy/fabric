import { randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { chmod, copyFile, link, lstat, lutimes, mkdir, opendir, readFile, readdir, readlink, realpath, rm, rmdir, symlink, utimes } from "node:fs/promises";
import { join, parse } from "node:path";
import { field } from "@fabric/contract/wire";
import { requireDisk } from "@fabric/guest/disk-backing";
import { privateDirectory, privateWrite } from "./provider-identity.ts";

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
  if (!(await statIfPresent(path))?.isDirectory()) return;
  await chmod(path, 0o700);
  for (const entry of await readdir(path, { withFileTypes: true })) {
    if (entry.isDirectory()) await permitRemoval(join(path, entry.name));
  }
}

async function statIfPresent(path: string) {
  try { return await lstat(path); }
  catch (error) { if (field(error, "code") !== "ENOENT") throw error; }
}

const ownerRecord = (generation: string) => `fabric-export-snapshot-v1 ${generation}\n`;
const ownerPath = (directory: string) => join(directory, "owner");
const leasePath = (directory: string) => join(directory, "lease.sqlite");

async function tryLease(directory: string) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(leasePath(directory), { timeout: 0 });
  try {
    db.exec("BEGIN IMMEDIATE");
    return { [Symbol.dispose]: () => db.close() };
  } catch (error) {
    db.close();
    const code = field(error, "errcode");
    if (typeof code !== "number" || (code & 0xff) !== 5) throw error; // SQLITE_BUSY
  }
}

/** Remove a tree whose directories may deny their owner access. */
export async function removeTree(tree: string) {
  try { await rm(tree, { recursive: true, force: true }); }
  catch {
    await permitRemoval(tree);
    await rm(tree, { recursive: true, force: true });
  }
}

async function removeSnapshot(directory: string) {
  await removeTree(join(directory, "tree"));
  await rm(directory, { recursive: true, force: true });
}

async function recordedOwner(directory: string, generation: string) {
  const owner = await statIfPresent(ownerPath(directory));
  if (!owner?.isFile() || owner.size !== ownerRecord(generation).length) return false;
  try { return await readFile(ownerPath(directory), "utf8") === ownerRecord(generation); }
  catch (error) { if (field(error, "code") !== "ENOENT") throw error; }
  return false;
}

const isPrivate = (info: BigIntStats) => info.isDirectory() && Number(info.uid) === process.getuid?.() && !(info.mode & 0o077n);

async function samePrivateDirectory(path: string, opened: BigIntStats) {
  try {
    const current = await lstat(path, { bigint: true });
    return isPrivate(current) && current.dev === opened.dev && current.ino === opened.ino && await realpath(path) === path;
  } catch (error) {
    if (field(error, "code") !== "ENOENT") throw error;
    return false;
  }
}

/** A local SQLite write lock lets the OS release a generation on death without PID or clock heuristics. */
export async function openExportSnapshots(home: string) {
  const path = join(await realpath(home), "export-snapshots");
  await privateDirectory(path);
  const storage = await lstat(path, { bigint: true });
  const invalidStore = () => new Error(`Not a private snapshot store: ${path}`);
  if (!isPrivate(storage)) throw invalidStore();
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const generation = entry.name;
    if (!entry.isDirectory() || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(generation)) continue;
    const directory = join(path, generation);
    if (!await recordedOwner(directory, generation) || !(await statIfPresent(leasePath(directory)))?.isFile()) continue;
    try {
      using lease = await tryLease(directory);
      if (lease && await recordedOwner(directory, generation)) await removeSnapshot(directory);
    } catch (error) {
      if (await recordedOwner(directory, generation)) throw error;
    }
  }

  return {
    path,
    async copy(source: string, signal?: AbortSignal) {
      signal?.throwIfAborted();
      if (!(await lstat(source)).isDirectory() || source === parse(source).root) throw new TypeError("Export a workspace directory");
      if (!await samePrivateDirectory(path, storage)) throw invalidStore();
      const generation = randomUUID();
      const privateDir = join(path, generation);
      const directory = join(privateDir, "tree");
      await mkdir(privateDir, { mode: 0o700 });
      const created = await lstat(privateDir, { bigint: true });
      const ownsGeneration = async () => await samePrivateDirectory(path, storage) && await samePrivateDirectory(privateDir, created);
      let lease: Awaited<ReturnType<typeof tryLease>>;
      let retiring: Promise<void> | undefined;
      const close = () => retiring ??= ownsGeneration().then(async owns => {
        if (owns) await removeSnapshot(privateDir);
      }).finally(() => lease?.[Symbol.dispose]());
      try {
        await requireDisk(privateDir, "Export snapshots");
        if (!await ownsGeneration()) throw invalidStore();
        signal?.throwIfAborted();
      } catch (error) {
        if (await ownsGeneration()) await rmdir(privateDir);
        throw error;
      }
      try {
        lease = await tryLease(privateDir);
        if (!lease) throw new Error("Could not acquire a new export snapshot lease");
        // No copied bytes exist until a recovery process can identify the generation and test its OS lock.
        await privateWrite(ownerPath(privateDir), ownerRecord(generation), true);
        await copyTree(source, directory, signal);
        if (!await ownsGeneration()) throw invalidStore();
        signal?.throwIfAborted();
        return { directory, close };
      } catch (error) {
        await close();
        throw error;
      }
    },
  };
}
