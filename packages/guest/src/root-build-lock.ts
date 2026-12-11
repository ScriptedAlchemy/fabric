import { field } from "@fabric/contract/wire";

/**
 * Try to reserve this cache key's stable SQLite inode. The empty database
 * holds no cache metadata; SQLite and the OS manage lock ownership, including
 * process death. Never unlink it, even after a crash or a failed build.
 */
export async function tryRootBuildLock(path: string): Promise<Disposable | undefined> {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path, { timeout: 0 });
  try {
    db.exec("BEGIN IMMEDIATE");
  } catch (error) {
    db.close();
    // Node exposes the numeric SQLite result for SQL errors. The low byte
    // remains the primary code even when extended result codes are enabled.
    const code = field(error, "errcode");
    if (typeof code === "number" && (code & 0xff) === 5 /* SQLITE_BUSY */) return;
    throw error;
  }
  return { [Symbol.dispose]: () => db.close() };
}
