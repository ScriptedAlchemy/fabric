import { archiveDigestStore, imageDocumentStore, workspaceIndexStore } from "./record-store.ts";
import { buildStore } from "./build-store.ts";
import { cacheStore, checkoutStore, homeImageStore, homeLayerStore, imageStore, layerStore, repositoryStore } from "./machine-store.ts";
import { setupStore, stagingStore } from "./staging-store.ts";

/** One thing a store keeps on this machine that nothing uses any more. */
export interface StoredItem {
  readonly path: string;
  readonly bytes: number;
  /** When it was last used, in milliseconds since the epoch. */
  readonly used: number;
  /** Why it can go. */
  readonly reason: string;
  /** Checks again that nothing uses it, then removes it. False when it changed or is in use now. */
  remove(): Promise<boolean>;
}

/**
 * How a store reports what `fabric clean` can remove. It lists only what it can prove is its own and unused, and
 * changes nothing. An unreadable path goes to `unreadable` and is not listed.
 */
export type HostStore = (home: string, unreadable: Set<string>) => Promise<StoredItem[]>;

/**
 * Every store, by its directory under a Fabric home, `setup` for what lies at the top of one, or its path from the
 * machine's own directory as `machine/...`. A new store belongs here.
 */
const hostStores: Readonly<Record<string, HostStore>> = {
  staging: stagingStore, "root-digests": archiveDigestStore, "image-documents": imageDocumentStore, "group-archives": workspaceIndexStore,
  builds: buildStore, setup: setupStore, "machine/git": repositoryStore, "machine/checkouts": checkoutStore, "machine/caches": cacheStore,
  "machine/images/layers": layerStore, "machine/images": imageStore, "fleet-roots/layers": homeLayerStore, "fleet-roots/images": homeImageStore,
};

export type StoreAction = Pick<StoredItem, "path" | "bytes" | "used" | "reason"> & {
  store: string;
  action: "would remove" | "removed" | "skipped";
};

export async function cleanStores(home: string, dryRun: boolean, unreadable: Set<string>) {
  const actions: StoreAction[] = [];
  for (const [store, list] of Object.entries(hostStores)) {
    for (const { remove, ...item } of await list(home, unreadable)) {
      actions.push({ store, ...item, action: dryRun ? "would remove" : await remove() ? "removed" : "skipped" });
    }
  }
  return actions;
}
