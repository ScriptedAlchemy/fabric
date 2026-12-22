import type { FileCreator } from "@fabric/contract/peer";
import type { NativeFileLocks } from "@fabric/peer/native";

export interface FileOwner {
  readonly uid: number;
  readonly gid: number;
}

type FileId = { readonly dev?: number | bigint; readonly ino?: number | bigint };

/**
 * Who the guests say owns each file of one export. The host keeps every file as its own user's. Records last as long as
 * the publication and are keyed by inode, so a rename and a hard link keep them. The native engine answers attributes
 * without JavaScript, so it holds a copy.
 */
export function createFileOwners(native?: NativeFileLocks) {
  const table = native?.newFileOwners() ?? 0n;
  const records = new Map<string, FileOwner>();
  let fallback: FileOwner | undefined;
  const key = ({ dev, ino }: FileId) => `${dev}:${ino}`;

  function remove(file: FileId) {
    if (records.delete(key(file))) native?.removeFileOwner(table, BigInt(file.dev!), BigInt(file.ino!));
  }

  const of = (file: FileId) => records.get(key(file)) ?? fallback;

  return {
    /** The engine's table for this export. */
    table,
    of,
    set(file: FileId, owner: FileCreator) {
      if (file.dev === undefined || file.ino === undefined) throw new Error("An owned file needs a stable identity");
      const { uid, gid } = { ...of(file), ...owner };
      // A creator the guest did not name leaves the file with the fallback owner.
      if (uid === undefined || gid === undefined || uid === fallback?.uid && gid === fallback.gid) return remove(file);
      records.set(key(file), { uid, gid });
      native?.setFileOwner(table, BigInt(file.dev), BigInt(file.ino), uid, gid);
    },
    /** The first owner given to the export's root also owns every file without a record, such as those the host creates. */
    setRoot(file: FileId, owner: FileCreator) {
      if (!fallback && owner.uid !== undefined && owner.gid !== undefined) {
        fallback = { uid: owner.uid, gid: owner.gid };
        native?.setDefaultFileOwner(table, owner.uid, owner.gid);
      } else this.set(file, owner);
    },
    remove,
    close() {
      records.clear();
      native?.releaseFileOwners(table);
    },
  };
}

export type FileOwners = ReturnType<typeof createFileOwners>;
