import { lstat, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { ifReadable } from "./disk-usage.ts";
import type { HostStore } from "./host-store.ts";

const days = 7;

/** Records under `name` that only save reading an archive, a workspace or a registry again. Each goes seven days after it was written. */
function recordStore(name: string, record: RegExp): HostStore {
  return async (home, unreadable) => {
    const directory = join(home, name);
    const recorded = async (path: string) => {
      const info = await lstat(path, { bigint: true });
      return info.isFile() && info.nlink === 1n && Number(info.uid) === process.getuid?.() ? info : undefined;
    };
    if (!(await ifReadable(directory, unreadable, lstat(directory)))?.isDirectory()) return [];
    const items = [];
    for (const file of await ifReadable(directory, unreadable, readdir(directory)) ?? []) {
      if (!record.test(file)) continue;
      const path = join(directory, file);
      const info = await ifReadable(path, unreadable, recorded(path));
      const used = Number(info?.mtimeMs);
      if (!info || Date.now() - used < days * 86_400_000) continue;
      items.push({
        path, used, bytes: Number(info.blocks) * 512, reason: `written more than ${days} days ago`,
        async remove() {
          const current = await recorded(path).catch(() => undefined);
          if (current?.ino !== info.ino || current.ctimeNs !== info.ctimeNs) return false;
          await unlink(path);
          return true;
        },
      });
    }
    return items;
  };
}

/** Digests of the archives given to `fabric run --root`. */
export const archiveDigestStore = recordStore("root-digests", /^[0-9a-f]{64}\.json$/);
/** Manifests and configurations of images named by digest, and what an interrupted write of one left. */
export const imageDocumentStore = recordStore("image-documents", /^(?:[0-9a-f]{64}|\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.partial)$/);
/** What `fabric groups` knows of a workspace, beside the archives it built. */
export const workspaceIndexStore = recordStore("group-archives", /^[0-9a-f]{64}\.index$/);
