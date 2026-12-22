import { constants } from "node:fs";
import { chmod, link, lstat, lutimes, mkdir, open, readdir, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { field } from "@fabric/contract/wire";
import { paxRecords, tarChecksumMatches, tarNumber, tarText } from "@fabric/guest/root-image";

const block = 512;

/**
 * Apply the changes of an overlay's upper directory, written as a pax tar, to `tree`. A character device 0:0 deletes a
 * file, and a directory marked opaque replaces the one below it. Entries keep their times, which build tools compare.
 *
 * The archive comes out of a guest that ran a job, so nothing in it is trusted. Every name stays below `tree`, no link is
 * followed to reach one, and a file is replaced by a new one, never written into, because `tree` shares its files with an
 * older version. Nobody else may change `tree` meanwhile.
 */
export async function applyOverlayChanges(archive: string, tree: string, signal: AbortSignal) {
  // The guest can leave a link or a pipe where the archive belongs.
  await using input = await open(archive, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  if (!(await input.stat()).isFile()) throw refused("is not a file");
  const directories = new Set<string>();

  /** The path of an entry, after every directory on the way is seen to be one. */
  async function below(name: string) {
    const parts = name.replace(/^(\.\/)+/, "").replace(/\/+$/, "").split("/");
    if (parts.length === 1 && (parts[0] === "" || parts[0] === ".")) return tree;
    if (parts.some(part => part === "" || part === "." || part === ".." || part.includes("\0") || part.includes("\ufffd"))) {
      throw refused(`has an unsafe name ${JSON.stringify(name)}`);
    }
    let parent = tree;
    for (const part of parts.slice(0, -1)) {
      parent = join(parent, part);
      if (directories.has(parent)) continue;
      if (!(await lstat(parent).catch(absent))?.isDirectory()) throw refused(`has ${JSON.stringify(name)} below something that is not a directory`);
      directories.add(parent);
    }
    return join(parent, parts.at(-1)!);
  }

  async function remove(path: string) {
    // What was below it is gone too.
    directories.clear();
    await rm(path, { recursive: true, force: true });
  }

  // Most entries are small, so one read ahead serves many of them.
  let window = Buffer.alloc(0), start = 0;
  async function read(position: number, length: number) {
    if (position < start || position + length > start + window.length) {
      const data = Buffer.allocUnsafe(Math.max(length, 1 << 20));
      let filled = 0;
      while (filled < length) {
        const { bytesRead } = await input.read(data, filled, data.length - filled, position + filled);
        if (!bytesRead) throw refused("ends inside an entry");
        filled += bytesRead;
      }
      window = data.subarray(0, filled);
      start = position;
    }
    return window.subarray(position - start, position - start + length);
  }

  /** A new file. Most names are new, so what is there is removed only when something is. */
  async function create(path: string) {
    try { return await open(path, "wx", 0o600); }
    catch (error) { if (field(error, "code") !== "EEXIST") throw error; }
    await remove(path);
    return open(path, "wx", 0o600);
  }

  let pax = new Map<string, string>();
  // A directory changes while its entries are written, so its time is set after all of them.
  const times = new Map<string, number>();
  for (let position = 0; ;) {
    signal.throwIfAborted();
    const header = await read(position, block);
    position += block;
    if (header.every(byte => byte === 0)) break;
    if (!tarChecksumMatches(header)) throw refused("has a damaged header");
    const type = String.fromCharCode(header[156] || 0x30);
    const record = (key: string) => pax.has(key) ? Buffer.from(pax.get(key)!, "latin1").toString() : undefined;
    const size = Number(record("size") ?? tarNumber(header, 124, 12));
    if (!Number.isSafeInteger(size) || size < 0) throw refused("has an entry without a valid size");
    if (type === "x") {
      if (size > 1 << 20) throw refused("has an oversized extended header");
      pax = paxRecords(await read(position, size));
      position += Math.ceil(size / block) * block;
      continue;
    }
    const prefix = tarText(header, 345, 155);
    const name = record("path") ?? (prefix ? `${prefix}/` : "") + tarText(header, 0, 100);
    const target = record("linkpath") ?? tarText(header, 157, 100);
    const mode = tarNumber(header, 100, 8);
    const time = Number(record("mtime") ?? tarNumber(header, 136, 12));
    if (!Number.isFinite(time)) throw refused("has an entry without a valid time");
    // Only a directory's mark is read. A rename or a change of metadata alone would leave the content in the old version.
    for (const key of pax.keys()) {
      if (/^SCHILY\.xattr\.trusted\.overlay\.(?:redirect|metacopy)$/.test(key)) throw refused(`has ${JSON.stringify(name)} without its own content`);
    }
    const opaque = record("SCHILY.xattr.trusted.overlay.opaque") === "y";
    pax = new Map();
    const path = await below(name);
    if (path === tree && type !== "5") throw refused("replaces its own root");
    if (type === "5") {
      const current = await lstat(path).catch(absent);
      if (current && !current.isDirectory()) await remove(path);
      if (opaque && path === tree) for (const child of await readdir(tree)) await remove(join(tree, child));
      else if (opaque) await remove(path);
      await mkdir(path).catch(error => { if (field(error, "code") !== "EEXIST") throw error; });
      await chmod(path, mode & 0o777 | 0o700);
      times.set(name, time);
    } else if (type === "0") {
      await using file = await create(path);
      for (let at = 0; at < size; at += 1 << 20) await file.writeFile(await read(position + at, Math.min(1 << 20, size - at)));
      await file.chmod(mode & 0o777 | 0o400);
      await file.utimes(time, time);
      position += Math.ceil(size / block) * block;
    } else if (type === "1") {
      const from = await below(target);
      if (from === path || !(await lstat(from).catch(absent))?.isFile()) throw refused(`links ${JSON.stringify(name)} to what is not another file`);
      await remove(path);
      await link(from, path);
    } else if (type === "2") {
      await remove(path);
      await symlink(target, path);
      await lutimes(path, time, time);
    } else if (type === "3" && !tarNumber(header, 329, 8) && !tarNumber(header, 337, 8) || type === "6") {
      // A deleted file. A pipe has no content to keep either.
      await remove(path);
    } else throw refused(`has ${JSON.stringify(name)} of a kind a cache cannot hold`);
  }
  // A later entry can have removed a directory or put a link where its parent was, so each path is checked again.
  directories.clear();
  for (const [name, time] of times) {
    signal.throwIfAborted();
    const path = await below(name).catch(() => undefined);
    if (path && (await lstat(path).catch(absent))?.isDirectory()) await lutimes(path, time, time);
  }
}

const refused = (why: string) => new Error(`The changes to the cache cannot be kept: the archive ${why}.`);

function absent(error: unknown): undefined {
  if (field(error, "code") !== "ENOENT") throw error;
}
