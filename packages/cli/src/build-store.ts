import { execFile } from "node:child_process";
import { lstat, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { providerAnswers, whileStopped } from "./control-socket.ts";
import { freedBytes, ifReadable } from "./disk-usage.ts";
import type { HostStore } from "./host-store.ts";

/**
 * Whether a process runs from `home`'s builds. A build ends itself once its service is gone, but it first stops its
 * jobs, and a replaced one holds neither the control socket nor the home meanwhile. Its command line names its CLI
 * there, through whatever link the service's record named the home.
 */
async function buildRuns(home: string) {
  const { stdout } = await promisify(execFile)("ps", ["-axww", "-o", "args="], { maxBuffer: 64 * 1024 ** 2 });
  for (const line of stdout.split("\n")) {
    for (const { index } of line.matchAll(/\/builds\/\d+\//g)) {
      // Neither the path nor the arguments before it are quoted, so any word can start the path.
      for (const { index: start } of line.slice(0, index).matchAll(/(?<=^|\s)\//g)) {
        if (await realpath(line.slice(start, index)).catch(() => undefined) === home) return true;
      }
    }
  }
  return false;
}

/** The builds a service ran from FABRIC_HOME/builds. Its next start would remove them, but a service that is gone has none. */
export const buildStore: HostStore = async (home, unreadable) => {
  const path = join(home, "builds");
  const info = await ifReadable(path, unreadable, lstat(path));
  if (!info?.isDirectory() || info.uid !== process.getuid?.() || info.mode & 0o077 ||
      await providerAnswers(home) || await buildRuns(home)) return [];
  return [{
    path, used: info.mtimeMs, reason: "no service runs here", bytes: await freedBytes(path, unreadable),
    remove: async () => await whileStopped(home, async () => {
      if (await buildRuns(home)) return false;
      await rm(path, { recursive: true, force: true });
      return true;
    }) ?? false,
  }];
};
