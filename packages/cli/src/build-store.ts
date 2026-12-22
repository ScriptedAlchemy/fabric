import { lstat, rm } from "node:fs/promises";
import { join } from "node:path";
import { providerAnswers, whileStopped } from "./control-socket.ts";
import { freedBytes, ifReadable } from "./disk-usage.ts";
import type { HostStore } from "./host-store.ts";

/** The builds a service ran from FABRIC_HOME/builds. Its next start would remove them, but a service that is gone has none. */
export const buildStore: HostStore = async (home, unreadable) => {
  const path = join(home, "builds");
  const info = await ifReadable(path, unreadable, lstat(path));
  if (!info?.isDirectory() || info.uid !== process.getuid?.() || info.mode & 0o077 || await providerAnswers(home)) return [];
  return [{
    path, used: info.mtimeMs, reason: "no service runs here", bytes: await freedBytes(path, unreadable),
    remove: () => whileStopped(home, () => rm(path, { recursive: true, force: true })),
  }];
};
