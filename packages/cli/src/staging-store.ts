import { lstat, readdir, realpath } from "node:fs/promises";
import { join, sep } from "node:path";
import { alive } from "@fabric/guest/work-disk";
import { providerAnswers } from "./control-socket.ts";
import { diskUsage, ifReadable } from "./disk-usage.ts";
import { removeTree } from "./environment-store.ts";
import type { HostStore, StoredItem } from "./host-store.ts";
import { exportedDirectories } from "./share.ts";

const day = 86_400_000;
/** How long a directory without a recorded owner stays. Builds from before owners were recorded left those. */
const unownedDays = 7;
const owned = /^([1-9]\d{0,9})-[A-Za-z0-9]{6}$/;
const staged = /^(?:[1-9]\d{0,9}|[a-z]+)-[A-Za-z0-9]{6}$/;
/** Directories that a setup, enrollment or speed benchmark makes at the top of a home. */
export const setup = /^\.(?:enroll|identity|peer-setup|service-setup|speed-(?:disk|export|native-mount|root))-[A-Za-z0-9]{6}$/;

async function privateDirectory(path: string) {
  const info = await lstat(path, { bigint: true });
  return info.isDirectory() && Number(info.uid) === process.getuid?.() && !(info.mode & 0o077n) ? info : undefined;
}

/** Why nothing uses the directory any more, or undefined while something may. */
async function unused(home: string, path: string, name: string, usedAt: number) {
  const pid = owned.exec(name)?.[1];
  if (pid ? alive(Number(pid)) : Date.now() - usedAt < unownedDays * day) return;
  // An export can outlive the process that staged it: fabric share runs on when only its parent was killed, and an
  // export drains after its owner ends. A provider that cannot say what it exports keeps everything.
  const exported = await exportedDirectories(home).catch(() => undefined);
  if (!exported || exported.some(directory => directory === path || directory.startsWith(path + sep))) return;
  // A benchmark keeps the homes of its providers in staging, and they can outlive it.
  for (const child of await readdir(path, { withFileTypes: true })) {
    if (child.isDirectory() && await providerAnswers(join(path, child.name))) return;
  }
  return pid ? "owner exited" : `no recorded owner, unused for ${unownedDays} days`;
}

/** The abandoned directories in `directory` whose names match, such as those of killed commands. */
async function abandoned(home: string, directory: string, names: RegExp, seen: Set<string>, unreadable: Set<string>) {
  const items: StoredItem[] = [];
  for (const name of await ifReadable(directory, unreadable, readdir(directory)) ?? []) {
    if (!names.test(name)) continue;
    const path = join(directory, name);
    const info = await ifReadable(path, unreadable, privateDirectory(path));
    if (!info) continue;
    const used = Number(info.mtimeMs);
    const reason = await ifReadable(path, unreadable, unused(home, path, name, used));
    if (!reason) continue;
    items.push({
      path, used, reason, bytes: await diskUsage(path, seen, unreadable),
      async remove() {
        const current = await privateDirectory(path).catch(() => undefined);
        if (current?.dev !== info.dev || current.ino !== info.ino || current.birthtimeNs !== info.birthtimeNs ||
            !await unused(home, path, name, used)) return false;
        await removeTree(path);
        return true;
      },
    });
  }
  return items;
}

/** What killed commands left in FABRIC_HOME/staging. Span scratch has its own owner records and cleaner. */
export const stagingStore: HostStore = async (home, unreadable) => {
  const seen = new Set<string>();
  const items = [];
  const staging = join(home, "staging");
  for (const label of await ifReadable(staging, unreadable, readdir(staging)) ?? []) {
    if (label === "span") continue;
    const located = join(staging, label);
    const directory = await ifReadable(located, unreadable, realpath(located));
    if (!directory || !await ifReadable(directory, unreadable, privateDirectory(directory))) continue;
    items.push(...await abandoned(home, directory, staged, seen, unreadable));
  }
  return items;
};

/** What an interrupted setup, enrollment or speed benchmark left at the top of the home. */
export const setupStore: HostStore = async (home, unreadable) => abandoned(home, home, setup, new Set(), unreadable);
