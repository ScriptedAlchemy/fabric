import { lstat, mkdtemp, readdir, rename, stat } from "node:fs/promises";
import { join } from "node:path";
import { tryRootBuildLock } from "@fabric/guest/root-build-lock";
import { alive } from "@fabric/guest/work-disk";
import { removeTree } from "@fabric/provider/export-snapshot";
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

/** Repositories whose last checkout is a week old. A provider that reads one holds its lock. */
export const repositoryStore: HostStore = async (_home, unreadable) => {
  const seen = new Set<string>(), items = [];
  const lastUse = async (path: string) => {
    const commits = join(path, "commits");
    const times = (await ifReadable(commits, unreadable, readdir(commits)) ?? [])
      .map(async name => (await ifReadable(commits, unreadable, stat(join(commits, name))))?.mtimeMs ?? 0);
    return Math.max((await stat(path)).mtimeMs, ...await Promise.all(times));
  };
  for (const { path } of await entries("git", /^[0-9a-f]{64}$/, unreadable)) {
    const used = await ifReadable(path, unreadable, lastUse(path));
    if (used === undefined || Date.now() - used < unusedMs) continue;
    items.push({
      path, used, reason: `unused for ${days} days`, bytes: await diskUsage(path, seen, unreadable),
      async remove() {
        using alone = await tryRootBuildLock(path + ".lock", "exclusive");
        if (!alone || await lastUse(path).catch(() => undefined) !== used) return false;
        // A repository goes at once or not at all, even when this process is killed.
        const going = await mkdtemp(join(machineDirectory(), "checkouts", `${process.pid}-`));
        await rename(path, join(going, "repository"));
        await removeTree(going);
        return true;
      },
    });
  }
  return items;
};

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
