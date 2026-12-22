import { lstat, mkdir, mkdtemp, readdir, rename, stat } from "node:fs/promises";
import { join } from "node:path";
import { tryRootBuildLock } from "@fabric/guest/root-build-lock";
import { alive } from "@fabric/guest/work-disk";
import { removeTree } from "@fabric/provider/export-snapshot";
import { lockCache } from "@fabric/provider/job-caches";
import { unusedMs } from "@fabric/provider/git-sources";
import { machineDirectory } from "@fabric/provider/provider-identity";
import { diskUsage, ifReadable } from "./disk-usage.ts";
import type { HostStore } from "./host-store.ts";

const days = unusedMs / 86_400_000;

/** The directories a store keeps under names of its own form, with their last use. Nothing else there is listed. */
async function entries(store: string, form: RegExp, unreadable: Set<string>) {
  const directory = join(machineDirectory(), store), found = [];
  for (const name of await ifReadable(directory, unreadable, readdir(directory)) ?? []) {
    const path = join(directory, name);
    const info = form.test(name) ? await ifReadable(path, unreadable, lstat(path)) : undefined;
    if (info?.isDirectory() && info.uid === process.getuid?.()) found.push({ name, path, used: info.mtimeMs });
  }
  return found;
}

/** A directory goes at once or not at all, even when this process is killed. */
async function discard(path: string) {
  const scratch = join(machineDirectory(), "checkouts");
  await mkdir(scratch, { recursive: true, mode: 0o700 });
  const going = await mkdtemp(join(scratch, `${process.pid}-`));
  await rename(path, join(going, "gone"));
  await removeTree(going);
}

/** Entries of a store that nobody used for a week, and that nobody holds now. */
function idleStore(store: string, lastUse: (path: string, unreadable: Set<string>) => Promise<number>,
  lock: (path: string) => Promise<Disposable | undefined>): HostStore {
  return async (_home, unreadable) => {
    const seen = new Set<string>(), items = [];
    for (const { path } of await entries(store, /^[0-9a-f]{64}$/, unreadable)) {
      const used = await ifReadable(path, unreadable, lastUse(path, unreadable));
      if (used === undefined || Date.now() - used < unusedMs) continue;
      items.push({
        path, used, reason: `unused for ${days} days`, bytes: await diskUsage(path, seen, unreadable),
        async remove() {
          using alone = await lock(path);
          if (!alone || await lastUse(path, new Set()).catch(() => undefined) !== used) return false;
          await discard(path);
          return true;
        },
      });
    }
    return items;
  };
}

/** A repository's last use is its last checkout. A provider that reads it holds its lock. */
export const repositoryStore = idleStore("git", async (path, unreadable) => {
  const commits = join(path, "commits");
  const times = (await ifReadable(commits, unreadable, readdir(commits)) ?? [])
    .map(async name => (await ifReadable(commits, unreadable, stat(join(commits, name))))?.mtimeMs ?? 0);
  return Math.max((await stat(path)).mtimeMs, ...await Promise.all(times));
}, path => tryRootBuildLock(path + ".lock", "exclusive"));

/** A job that opens a cache touches it. A provider that serves one of its versions holds that version's lock. */
export const cacheStore = idleStore("caches", async path => (await stat(path)).mtimeMs, lockCache);

/** Checkouts and unfinished fetches of providers that are gone. A provider removes them too when it starts. */
export const checkoutStore: HostStore = async (_home, unreadable) => {
  const seen = new Set<string>(), items = [];
  for (const { name, path, used } of await entries("checkouts", /^[1-9]\d{0,9}-[A-Za-z0-9]{6}$/, unreadable)) {
    const gone = () => !alive(Number(name.split("-")[0]));
    if (gone()) items.push({
      path, used, reason: "owner exited", bytes: await diskUsage(path, seen, unreadable),
      async remove() {
        if (!gone()) return false;
        await removeTree(path);
        return true;
      },
    });
  }
  return items;
};
