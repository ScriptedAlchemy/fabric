import { createHash, randomUUID } from "node:crypto";
import { link, lstat, lutimes, mkdir, readdir, readFile, readlink, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { field } from "@fabric/contract/wire";
import { tryRootBuildLock } from "@fabric/guest/root-build-lock";
import { diskFloorBytes } from "@fabric/guest/work-disk";
import { removeTree } from "./export-snapshot.ts";
import { machineScratch } from "./machine-scratch.ts";
import { applyOverlayChanges } from "./overlay-changes.ts";
import { machineDirectory, privateWrite } from "./provider-identity.ts";

/** One job's view of a named cache. */
export interface JobCache {
  /** The last kept version, or an empty directory. Other jobs read it too, so serve it read-only. */
  readonly directory: string;
  /**
   * Make the next version from this one and the archive of what a job's overlay over it holds. Answers with a sentence
   * for people when the cache starts again from empty instead.
   */
  keep(changes: string, signal: AbortSignal): Promise<string | undefined>;
  close(): Promise<void>;
}

/**
 * The named caches one machine keeps for each project and submitter. A version never changes. Keeping makes a new one,
 * with hard links to the files that stay, and publishes it by one rename: of two jobs that keep at once, the last wins,
 * whole. A job that reads a version holds its lock, and a replaced version goes when nobody does. A cache that would
 * outgrow `maxBytes` starts again from empty, because nothing says which of its files the next job needs.
 */
export function jobCaches(machine = machineDirectory(), { floorBytes = diskFloorBytes, maxBytes = 16 * 2 ** 30 } = {}) {
  const caches = join(machine, "caches");
  const { ready, work } = machineScratch(machine, floorBytes, "the cache", message => new Error(message), [caches]);

  /** Remove the versions that nobody reads and the pointer does not name. */
  async function prune(cache: string) {
    for (const id of await readdir(join(cache, "versions")).catch(absent) ?? []) {
      const version = join(cache, "versions", id);
      using alone = await lockVersion(version, "exclusive");
      // Its publisher held the lock until the pointer named it, so the pointer is read after the lock.
      if (!alone || await current(cache) === id) continue;
      await work(AbortSignal.timeout(10 * 60_000), async directory => rename(version, join(directory, "gone")));
    }
  }

  return {
    async open(project: string, name: string, submitter: string, signal: AbortSignal): Promise<JobCache> {
      if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(name)) throw new Error(`A cache's name has lowercase letters, digits, dots, dashes and underscores: ${JSON.stringify(name)}.`);
      await ready();
      const cache = join(caches, createHash("sha256").update(JSON.stringify([project, name, submitter])).digest("hex"));
      let base: string | undefined, held: Disposable | undefined;
      for (;;) {
        signal.throwIfAborted();
        const id = await current(cache);
        if (id === undefined) break;
        const version = join(cache, "versions", id);
        const lock = await lockVersion(version, "read");
        const there = await lstat(join(version, "tree")).catch(absent);
        if (lock && there) { held = lock; base = join(version, "tree"); break; }
        lock?.[Symbol.dispose]();
        // A version that was just replaced is no longer the current one. One that still is, and is gone, never comes back.
        if (!there && await current(cache) === id) break;
        await delay(20, undefined, { signal });
      }
      const now = new Date();
      await utimes(cache, now, now).catch(absent);
      const directory = base ?? await work(signal, async directory => directory, true);
      return {
        directory,
        async keep(changes, signal) {
          return work(signal, async (scratch, signal) => {
            const version = join(scratch, "version"), tree = join(version, "tree");
            await mkdir(version);
            if (base) await clone(base, tree, signal);
            else await mkdir(tree, { mode: 0o700 });
            await applyOverlayChanges(changes, tree, signal);
            if (await treeBytes(tree) > maxBytes) {
              await rm(join(cache, "current"), { force: true });
              return `The ${name} cache was over its limit of ${Math.round(maxBytes / 2 ** 20)} MiB, so the next job starts with an empty one.`;
            }
            await writeFile(join(version, "lock"), "");
            using _publishing = await lockVersion(version, "read");
            const id = randomUUID();
            await mkdir(join(cache, "versions"), { recursive: true, mode: 0o700 });
            await rename(version, join(cache, "versions", id));
            await privateWrite(join(cache, "current"), id);
          });
        },
        async close() {
          held?.[Symbol.dispose]();
          held = undefined;
          if (!base) await removeTree(directory);
          await prune(cache);
        },
      };
    },
  };
}

const current = async (cache: string) => (await readFile(join(cache, "current"), "utf8").catch(absent)) || undefined;

/** The lock of a version lies in it, so it goes with it. A version that has just gone answers as a busy one does. */
async function lockVersion(version: string, mode: "read" | "exclusive") {
  try { return await tryRootBuildLock(join(version, "lock"), mode); }
  catch (error) {
    if (await lstat(version).catch(absent)) throw error;
  }
}

/** Every version of a cache at once, to remove all of it. Nothing when a job reads any of them. */
export async function lockCache(cache: string): Promise<Disposable | undefined> {
  const held: Disposable[] = [];
  const release = () => { for (const lock of held) lock[Symbol.dispose](); };
  for (const id of await readdir(join(cache, "versions")).catch(absent) ?? []) {
    const lock = await lockVersion(join(cache, "versions", id), "exclusive");
    if (!lock) return void release();
    held.push(lock);
  }
  return { [Symbol.dispose]: release };
}

/** A copy of a version that shares its files. Nothing writes into a file of a version, so sharing is safe. */
async function clone(from: string, to: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const info = await lstat(from);
  await mkdir(to, { mode: info.mode & 0o777 });
  for (const entry of await readdir(from, { withFileTypes: true })) {
    const [source, target] = [join(from, entry.name), join(to, entry.name)];
    if (entry.isDirectory()) await clone(source, target, signal);
    else if (entry.isSymbolicLink()) {
      await symlink(await readlink(source), target);
      const { atimeMs, mtimeMs } = await lstat(source);
      await lutimes(target, atimeMs / 1000, mtimeMs / 1000);
    } else await link(source, target);
  }
  await utimes(to, info.atimeMs / 1000, info.mtimeMs / 1000);
}

/** The disk space a version takes, with a file of several names counted once. */
async function treeBytes(tree: string, seen = new Set<number>()): Promise<number> {
  let bytes = 0;
  for (const entry of await readdir(tree, { withFileTypes: true })) {
    const path = join(tree, entry.name), info = await lstat(path);
    if (seen.has(info.ino)) continue;
    seen.add(info.ino);
    bytes += info.blocks * 512 + (entry.isDirectory() ? await treeBytes(path, seen) : 0);
  }
  return bytes;
}

function absent(error: unknown): undefined {
  if (field(error, "code") !== "ENOENT") throw error;
}
