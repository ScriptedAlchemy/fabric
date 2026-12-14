import { constants } from "node:fs";
import { chmod, link, lstat, mkdir, open, rename, symlink, unlink } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { createGunzip } from "node:zlib";

const roots = ["tmp", "var-tmp", "home"];
const maxHeaderBytes = 32 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true });
const invalid = (detail: string) => new Error(`Invalid Span seed archive. ${detail}`);

function seedPath(path: unknown) {
  if (typeof path !== "string" || Buffer.byteLength(path) > 4096 || path.includes("\0") ||
      process.platform === "win32" && /[\\:]/.test(path)) throw invalid("Invalid path.");
  const parts = path.split("/");
  if (!roots.includes(parts[0]!) || parts.some(part => !part || part === "." || part === ".." || Buffer.byteLength(part) > 255)) {
    throw invalid(`Invalid path ${JSON.stringify(path)}.`);
  }
  return path;
}

function parseEntry(line: Buffer) {
  const value: unknown = JSON.parse(utf8.decode(line));
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw invalid("Expected an entry.");
  const path = seedPath("path" in value && value.path);
  const mode = "mode" in value ? value.mode : undefined;
  if (typeof mode !== "number" || !Number.isInteger(mode) || mode < 0 || mode > 0o7777) throw invalid("Invalid mode.");
  const kind = "kind" in value && value.kind;
  switch (kind) {
    case "directory": return { kind, path, mode } as const;
    case "file": {
      const size = "size" in value ? value.size : 0;
      if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) throw invalid("Invalid file size.");
      return { kind, path, mode, size } as const;
    }
    case "hardlink": return { kind, path, target: seedPath("target" in value && value.target) } as const;
    case "symlink": {
      const target = "target" in value && value.target;
      if (typeof target !== "string" || !target || target.includes("\0")) throw invalid("Invalid symlink target.");
      return { kind, path, target } as const;
    }
    default: throw invalid("Unknown entry type.");
  }
}

/** Decode the guest's gzip stream in an unexported directory. Paths and hard links name earlier real entries. */
async function unpackSpanSeed(source: AsyncIterable<Buffer>, directory: string, signal: AbortSignal) {
  const chunks = source[Symbol.asyncIterator]();
  let chunk: Buffer = Buffer.alloc(0);
  const more = async () => {
    signal.throwIfAborted();
    const next = await chunks.next();
    if (next.done) return false;
    chunk = next.value;
    return true;
  };
  const line = async () => {
    const parts: Buffer[] = [];
    let bytes = 0;
    for (;;) {
      if (!chunk.length && !await more()) {
        if (bytes) throw invalid("Incomplete entry header.");
        return undefined;
      }
      const end = chunk.indexOf(10);
      const length = end === -1 ? chunk.length : end;
      bytes += length;
      if (bytes > maxHeaderBytes) throw invalid("Entry header is too large.");
      parts.push(chunk.subarray(0, length));
      chunk = chunk.subarray(end === -1 ? length : length + 1);
      if (end !== -1) return parts.length === 1 ? parts[0] : Buffer.concat(parts, bytes);
    }
  };
  const directories = new Map<string, number>();
  try {
    for (let header; (header = await line()) !== undefined;) {
      signal.throwIfAborted();
      const entry = parseEntry(header);
      const slash = entry.path.lastIndexOf("/");
      if (slash === -1 ? entry.kind !== "directory" : !directories.has(entry.path.slice(0, slash))) {
        throw invalid(`Missing parent directory for ${JSON.stringify(entry.path)}.`);
      }
      const path = join(directory, entry.path);
      switch (entry.kind) {
        case "directory":
          await mkdir(path, { mode: 0o700 });
          directories.set(entry.path, entry.mode);
          break;
        case "file": {
          await using file = await open(path, "wx", 0o600);
          let remaining = entry.size;
          while (remaining > 0) {
            if (!chunk.length && !await more()) throw invalid("Incomplete file contents.");
            const length = Math.min(remaining, chunk.length);
            const { bytesWritten } = await file.write(chunk, 0, length);
            if (!bytesWritten) throw new Error("Could not write the Span seed file.");
            chunk = chunk.subarray(bytesWritten);
            remaining -= bytesWritten;
          }
          await file.chmod(entry.mode);
          break;
        }
        case "symlink":
          await symlink(entry.target, path);
          break;
        case "hardlink": {
          const target = join(directory, entry.target);
          const parent = entry.target.slice(0, entry.target.lastIndexOf("/"));
          if (entry.path.split("/")[0] !== entry.target.split("/")[0] || !directories.has(parent) ||
              !await lstat(target).then(info => info.isFile(), () => false)) {
            throw invalid(`Invalid hard link target ${JSON.stringify(entry.target)}.`);
          }
          await link(target, path);
          break;
        }
      }
    }
    if (!directories.has("tmp") || !directories.has("var-tmp")) throw invalid("Missing temporary directories.");
    // A parent's final mode may refuse search or writes. Apply it after all of its descendants.
    for (const [path, mode] of [...directories].reverse()) {
      signal.throwIfAborted();
      await chmod(join(directory, path), mode);
    }
  } finally {
    await chunks.return?.();
  }
}

/** The guest renames the archive after closing it. The directory rename publishes all seeds at once. */
export async function publishSpanSeed(exported: string, staging: string, signal: AbortSignal) {
  const archive = join(exported, ".seed");
  const waitForArchive = async () => {
    for (;;) {
      signal.throwIfAborted();
      try { return await open(archive, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        await sleep(50, undefined, { signal });
      }
    }
  };
  {
    await using input = await waitForArchive();
    if (!(await input.stat()).isFile()) throw invalid("Expected an archive file.");
    await mkdir(staging, { mode: 0o700 });
    await pipeline(input.createReadStream({ autoClose: false }), createGunzip(),
      async source => unpackSpanSeed(source, staging, signal), { signal });
  }
  await unlink(archive);
  signal.throwIfAborted();
  await rename(staging, join(exported, "trees"));
}
