import type { FileCreator } from "@fabric/contract/peer";
import type { NativeFileLocks } from "@fabric/peer/native";

export interface FileOwner {
  readonly uid: number;
  readonly gid: number;
}

export type FileId = {
  readonly dev?: number | bigint; readonly ino?: number | bigint; readonly nlink?: number | bigint;
  /** When the inode was created. A host that cannot say leaves it out or answers 0. */
  readonly birthtimeNs?: bigint;
};

/** The owner a guest shows for a file whose exporter names none. */
const unnamedOwner: FileOwner = { uid: 1000, gid: 1000 };
/** Records kept for files without a name, which a guest can still hold open. The oldest goes first. */
const maxUnlinked = 4096;
/** A file's birth time comes from a clock that can run this far behind Date.now(). */
const clockSlackMs = 20;
/** How long one request waits in all for creations that do not end. */
const patienceMs = 1000;

/** One request's limit, which starts with its first wait. */
export interface Patience { until?: number }

/**
 * Who the guests say owns each file of one export. The host keeps every file as its own user's. Records last as long as
 * the publication and are keyed by inode, so a rename and a hard link keep them. An inode number returns once its file is
 * gone, so a record also holds the birth time and does not apply to a file born later. A file born earlier is the same
 * one: macOS moves the birth time back with the modification time. The native engine answers attributes without
 * JavaScript, so it holds a copy.
 *
 * A new file's name can be seen before its owner is recorded here. A lookup that finds a file without a record, born since
 * a creation began that is still in progress, waits for that creation to end, for a second at most. It never guesses whose file it found: the
 * name says nothing, because another guest or a host process can win it or link its own file there.
 *
 * Every file has an owner from the start. Clients take one in the attributes to mean that the export records creators.
 */
export function createFileOwners(native?: NativeFileLocks) {
  const table = native?.newFileOwners() ?? 0n;
  const records = new Map<string, FileOwner & { readonly birth: bigint }>();
  const unlinked = new Set<string>();
  let fallback = unnamedOwner;
  let rooted = false;
  const creations = new Set<{ readonly since: bigint; readonly ended: Promise<void>; end(): void }>();
  native?.setDefaultFileOwner(table, fallback.uid, fallback.gid);
  const key = ({ dev, ino }: FileId) => `${dev}:${ino}`;

  function drop(id: string) {
    unlinked.delete(id);
    if (!records.delete(id)) return;
    const [dev, ino] = id.split(":") as [string, string];
    native?.removeFileOwner(table, BigInt(dev), BigInt(ino));
  }

  function recorded(file: FileId) {
    const record = records.get(key(file));
    return record && !(record.birth && file.birthtimeNs && file.birthtimeNs > record.birth) ? record : undefined;
  }

  const of = (file: FileId): FileOwner => recorded(file) ?? fallback;

  /** The file lost its last name. Open files keep their owner, unless only the inode number could identify the record. */
  function unlink(file: FileId) {
    const id = key(file);
    const record = records.get(id);
    if (!record) return;
    if (!record.birth) return drop(id);
    unlinked.add(id);
    if (unlinked.size > maxUnlinked) drop(unlinked.values().next().value!);
  }

  function release() { for (const { end } of creations) end(); }

  return {
    /** The engine's table for this export. */
    table,
    of,
    set(file: FileId, owner: FileCreator) {
      if (file.dev === undefined || file.ino === undefined) throw new Error("An owned file needs a stable identity");
      const { uid, gid } = { ...of(file), ...owner };
      const id = key(file);
      unlinked.delete(id);
      if (rooted && uid === fallback.uid && gid === fallback.gid) return drop(id);
      const birth = file.birthtimeNs ?? 0n;
      records.set(id, { uid, gid, birth });
      native?.setFileOwner(table, BigInt(file.dev), BigInt(file.ino), birth, uid, gid);
      if (file.nlink !== undefined && Number(file.nlink) === 0) unlink(file);
    },
    /** The first owner given to the export's root also owns every file without a record, such as those the host creates. */
    setRoot(file: FileId, owner: FileCreator) {
      if (rooted || owner.uid === undefined || owner.gid === undefined) return this.set(file, owner);
      fallback = { uid: owner.uid, gid: owner.gid };
      rooted = true;
      native?.setDefaultFileOwner(table, owner.uid, owner.gid);
    },
    unlink,
    /** A guest is about to create a file for this owner. Call `end` once `set` has the owner or the creation has failed. */
    begin(creator: FileCreator) {
      // A file that gets the usual owner shows it without a record.
      if ((creator.uid ?? fallback.uid) === fallback.uid && (creator.gid ?? fallback.gid) === fallback.gid) return () => {};
      const since = BigInt(Date.now() - clockSlackMs) * 1_000_000n;
      const { promise: ended, resolve } = Promise.withResolvers<void>();
      const id = native?.beginFileCreation(table, since);
      const creation = { since, ended, end() {
        if (!creations.delete(creation)) return;
        if (id !== undefined) native?.endFileCreation(table, id);
        resolve();
      } };
      creations.add(creation);
      return creation.end;
    },
    /** Wait for the creations in progress that could have made this file. */
    async settled(file: FileId, patience: Patience) {
      if (!creations.size || recorded(file)) return;
      const possible = Array.from(creations).filter(({ since }) => !file.birthtimeNs || file.birthtimeNs >= since);
      const now = performance.now();
      const remaining = (patience.until ??= now + patienceMs) - now;
      if (!possible.length || remaining <= 0) return;
      const { promise, resolve } = Promise.withResolvers<void>();
      const timer = setTimeout(() => {
        patience.until = 0;
        resolve();
      }, remaining);
      void Promise.all(possible.map(({ ended }) => ended)).then(() => resolve());
      try { await promise; }
      finally { clearTimeout(timer); }
    },
    /** The export is closing. Lookups stop waiting for creations. */
    release,
    close() {
      release();
      records.clear();
      unlinked.clear();
      native?.releaseFileOwners(table);
    },
  };
}

export type FileOwners = ReturnType<typeof createFileOwners>;
