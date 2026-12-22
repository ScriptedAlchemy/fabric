import { lstat, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { field } from "@fabric/contract/wire";
import { alive } from "@fabric/guest/work-disk";
import { requestControl } from "./control-socket.ts";
import { diskUsage, skippedPath } from "./disk-usage.ts";
import { removeTree } from "./environment-store.ts";
import type { HostStore } from "./host-store.ts";

const day = 86_400_000;
/** How long a directory without a recorded owner stays. Builds from before owners were recorded left those. */
const unownedDays = 7;
const owned = /^([1-9]\d{0,9})-[A-Za-z0-9]{6}$/;
const unowned = /^[a-z]+-[A-Za-z0-9]{6}$/;

/** Whether a provider answers in `home`. Anything but a missing or refused socket counts as one. */
async function providerAnswers(home: string) {
  try {
    (await requestControl(home, { method: "GET", path: "/version", signal: AbortSignal.timeout(2_000) })).resume();
    return true;
  } catch (error) {
    return !["ENOENT", "ENOTDIR", "ECONNREFUSED"].includes(String(field(error, "code")));
  }
}

async function privateDirectory(path: string) {
  const info = await lstat(path, { bigint: true });
  return info.isDirectory() && Number(info.uid) === process.getuid?.() && !(info.mode & 0o077n) ? info : undefined;
}

/** Why nothing uses the directory any more, or undefined while something may. */
async function unused(path: string, name: string, usedAt: number) {
  const pid = owned.exec(name)?.[1];
  if (pid ? alive(Number(pid)) : !unowned.test(name) || Date.now() - usedAt < unownedDays * day) return;
  // A benchmark keeps the homes of its providers in staging, and they can outlive it.
  for (const child of await readdir(path, { withFileTypes: true })) {
    if (child.isDirectory() && await providerAnswers(join(path, child.name))) return;
  }
  return pid ? "owner exited" : `no recorded owner, unused for ${unownedDays} days`;
}

/** What killed commands left in FABRIC_HOME/staging. Span scratch has its own owner records and cleaner. */
export const stagingStore: HostStore = async (home, unreadable) => {
  const seen = new Set<string>();
  const readable = async <T>(path: string, read: Promise<T>) => read.catch(error => { skippedPath(error, path, unreadable); });
  const items = [];
  const staging = join(home, "staging");
  for (const label of await readable(staging, readdir(staging)) ?? []) {
    if (label === "span") continue;
    const located = join(staging, label);
    const directory = await readable(located, realpath(located));
    if (!directory || !await readable(directory, privateDirectory(directory))) continue;
    for (const name of await readable(directory, readdir(directory)) ?? []) {
      const path = join(directory, name);
      const info = await readable(path, privateDirectory(path));
      if (!info) continue;
      const used = Number(info.mtimeMs);
      const reason = await readable(path, unused(path, name, used));
      if (!reason) continue;
      items.push({
        path, used, reason, bytes: await diskUsage(path, seen, unreadable),
        async remove() {
          const current = await privateDirectory(path).catch(() => undefined);
          if (current?.dev !== info.dev || current.ino !== info.ino || current.birthtimeNs !== info.birthtimeNs ||
              !await unused(path, name, used)) return false;
          await removeTree(path);
          return true;
        },
      });
    }
  }
  return items;
};
