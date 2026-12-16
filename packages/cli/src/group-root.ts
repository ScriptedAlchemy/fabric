import { createHash, randomUUID } from "node:crypto";
import { constants, createWriteStream, lstatSync } from "node:fs";
import type { BigIntStats } from "node:fs";
import { lstat, mkdtemp, open, readdir, readFile, readlink, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { field } from "@fabric/contract/wire";
import { archiveUser, composeWorkspaceArchive, prepareContainerArchive } from "@fabric/guest/root-image";
import type { PreparedArchive } from "@fabric/guest/root-image";
import { prepareImageArchive } from "./container-image.ts";
import type { ContainerImage } from "./container-image.ts";
import { stagingDirectory, stagingPath } from "./staging.ts";

export type WorkspaceEntry =
  | { readonly kind: "file"; readonly mode: number; readonly sha256: string; readonly size: number }
  | { readonly kind: "directory"; readonly mode: number }
  | { readonly kind: "symlink"; readonly target: string };

const block = 512;
const zeros = Buffer.alloc(2 * block);
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const noFollow = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
type Owner = { uid: number; gid: number };

function tarHeader(path: Buffer, type: string, mode: number, size: number, owner: Owner, target?: Buffer) {
  const header = Buffer.alloc(block);
  function octal(value: number, offset: number, width: number) {
    const digits = value.toString(8);
    if (digits.length < width) header.write(digits.padStart(width - 1, "0"), offset, "ascii");
    else {
      header.writeBigUInt64BE(BigInt(value), offset + width - 8);
      header[offset]! |= 0x80;
    }
  }
  path.copy(header, 0, 0, 100);
  octal(mode, 100, 8);
  octal(owner.uid, 108, 8);
  octal(owner.gid, 116, 8);
  octal(size, 124, 12);
  octal(0, 136, 12);
  header.write(type, 156, "ascii");
  target?.copy(header, 157, 0, 100);
  header.write("ustar\x0000", 257, "ascii");
  header.fill(32, 148, 156);
  header.write(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0") + "\0 ", 148, "ascii");
  return header;
}

function padding(size: number) {
  return zeros.subarray(0, (block - size % block) % block);
}

function* tarEntry(name: string, type: string, mode: number, size: number, owner: Owner, link?: Buffer) {
  const path = Buffer.from(name);
  // BusyBox reads GNU long names and link targets. The payload includes a terminating NUL.
  for (const [field, kind] of [[link, "K"], [path, "L"]] as const) {
    if (!field || field.length <= 100) continue;
    yield tarHeader(Buffer.from("././@LongLink"), kind, 0, field.length + 1, owner);
    yield field;
    yield zeros.subarray(0, 1);
    yield padding(field.length + 1);
  }
  yield tarHeader(path, type, mode, size, owner, link);
}

function sameEntry(before: BigIntStats, after: BigIntStats) {
  return before.dev === after.dev && before.ino === after.ino && before.mode === after.mode && before.size === after.size &&
    before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}

function changed(path: string) {
  return new Error(`Workspace entry ${JSON.stringify(path)} changed during the snapshot. Keep the workspace quiescent while it is read.`);
}

function decodePath(bytes: Buffer, at: string) {
  try { return utf8.decode(bytes); }
  catch (cause) { throw new Error(`Workspace ${at} is not valid UTF-8.`, { cause }); }
}

function directoryListingPath(path: string, fd: number) {
  return process.platform === "linux" ? `/proc/self/fd/${fd}` : path;
}

async function snapshotWorkspace(source: string, root: BigIntStats, archive: string, owner: Owner, signal: AbortSignal) {
  const baseline = new Map<string, WorkspaceEntry>();
  const observed = new Map<string, BigIntStats>();
  const digest = createHash("sha256");

  async function* visit(path: string, before: BigIntStats, parent: string): AsyncGenerator<Buffer> {
    signal.throwIfAborted();
    observed.set(path, before);
    const mode = Number(before.mode & 0o1777n);
    const name = path ? `workspace/${path}` : "workspace";
    const file = path ? join(parent, basename(path)) : source;
    if (before.isDirectory()) {
      await using directory = await open(file, noFollow | constants.O_DIRECTORY);
      if (!sameEntry(before, await directory.stat({ bigint: true }))) throw changed(path);
      if (path) baseline.set(path, { kind: "directory", mode });
      yield* tarEntry(name, "5", mode, 0, owner);
      const anchor = directoryListingPath(file, directory.fd);
      if (!sameEntry(before, await lstat(file, { bigint: true }))) throw changed(path);
      const children = await readdir(anchor, { encoding: "buffer" });
      if (!sameEntry(before, await lstat(file, { bigint: true }))) throw changed(path);
      for (const bytes of children.sort(Buffer.compare)) {
        signal.throwIfAborted();
        const child = decodePath(bytes, `name under ${JSON.stringify(path || ".")}`);
        const childPath = path ? `${path}/${child}` : child;
        if (child.includes("\\") || child.normalize("NFC") !== child || bytes.length > 255 || Buffer.byteLength(`/${name}/${child}`) >= 4096) {
          throw new Error(`Workspace entry ${JSON.stringify(childPath)} needs a normalized relative path.`);
        }
        const facts = await lstat(join(anchor, child), { bigint: true });
        yield* visit(childPath, facts, anchor);
      }
      if (!sameEntry(before, await directory.stat({ bigint: true }))) throw changed(path);
    } else if (before.isFile()) {
      const size = Number(before.size);
      if (!Number.isSafeInteger(size)) throw new Error(`Workspace file ${JSON.stringify(path)} is too large to archive.`);
      await using fd = await open(file, noFollow);
      if (!sameEntry(before, await fd.stat({ bigint: true }))) throw changed(path);
      yield* tarEntry(name, "0", mode, size, owner);
      const hash = createHash("sha256");
      let bytes = 0;
      if (size) {
        for await (const chunk of fd.createReadStream({ end: size - 1, autoClose: false, signal }) as AsyncIterable<Buffer>) {
          bytes += chunk.length;
          hash.update(chunk);
          yield chunk;
        }
      }
      if (bytes !== size || !sameEntry(before, await fd.stat({ bigint: true }))) throw changed(path);
      yield padding(size);
      baseline.set(path, { kind: "file", mode, sha256: hash.digest("hex"), size });
    } else if (before.isSymbolicLink()) {
      const target = await readlink(file, { encoding: "buffer" });
      baseline.set(path, { kind: "symlink", target: decodePath(target, `link target at ${JSON.stringify(path)}`) });
      yield* tarEntry(name, "2", 0o777, 0, owner, target);
    } else throw new Error(`Workspace entry ${JSON.stringify(path)} is a special file. Only files, directories and symbolic links are supported.`);
  }

  async function assertUnchanged() {
    for (const [path, before] of observed) {
      signal.throwIfAborted();
      const after = await lstat(join(source, path), { bigint: true }).catch(error => {
        if (error?.code === "ENOENT" || error?.code === "ENOTDIR") throw changed(path);
        throw error;
      });
      if (!sameEntry(before, after)) throw changed(path);
    }
  }

  async function* entries() {
    for await (const chunk of visit("", root, source)) {
      digest.update(chunk);
      yield chunk;
    }
    await assertUnchanged();
    digest.update(zeros);
    yield zeros;
  }

  await pipeline(entries(), createWriteStream(archive, { flags: "wx", mode: 0o600 }), { signal });
  return { baseline, digest: digest.digest("hex"), observed };
}

async function prospectivePath(path: string): Promise<string> {
  try { return await realpath(path); }
  catch (error) {
    if (field(error, "code") !== "ENOENT" || dirname(path) === path) throw error;
    return join(await prospectivePath(dirname(path)), basename(path));
  }
}

function contains(directory: string, path: string) {
  const name = relative(directory, path);
  return !isAbsolute(name) && name !== ".." && !name.startsWith(`..${sep}`);
}

async function workspaceOwner(archive: string, user: string | undefined, signal: AbortSignal): Promise<Owner> {
  if (user === undefined) return { uid: 0, gid: 0 };
  const [name, group, ...extra] = user.split(":");
  if (!name || extra.length || (group !== undefined && !/^\d+$/.test(group))) {
    throw new Error(`Unsupported image user ${JSON.stringify(user)} for groups. Use a bare user or a numeric group.`);
  }
  const owner = group !== undefined && /^\d+$/.test(name)
    ? { uid: Number(name), gid: Number(group) }
    : await archiveUser(archive, name, signal);
  if (group !== undefined) owner.gid = Number(group);
  if (owner.uid >= 0xffffffff || owner.gid >= 0xffffffff) {
    throw new Error(`Image user ${JSON.stringify(user)} has a UID or GID outside the supported Linux ownership range.`);
  }
  return owner;
}

type FileEdit = { path: string; base64: string };
type WorkspaceIndex = {
  digest: string;
  entries: [string, WorkspaceEntry][];
  rootMode: number;
  stamps: [string, string][];
};

function stamp(info: BigIntStats) {
  return [info.dev, info.ino, info.mode, info.size, info.ctimeNs, info.mtimeNs].join(":");
}

function snapshotDigest(root: BigIntStats, owner: Owner, entries: ReadonlyMap<string, WorkspaceEntry>) {
  return createHash("sha256").update(JSON.stringify([Number(root.mode & 0o1777n), owner, [...entries]])).digest("hex");
}

async function loadIndex(path: string): Promise<WorkspaceIndex | undefined> {
  const raw = await readFile(path, "utf8").catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!raw || createHash("sha256").update(raw.slice(64)).digest("hex") !== raw.slice(0, 64)) return;
  return JSON.parse(raw.slice(64));
}

async function saveIndex(path: string, index: WorkspaceIndex) {
  const data = JSON.stringify(index);
  const temp = path + "." + randomUUID();
  try {
    await writeFile(temp, createHash("sha256").update(data).digest("hex") + data, { flag: "wx", mode: 0o600 });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

async function reuseWorkspace(source: string, root: BigIntStats, index: WorkspaceIndex, signal: AbortSignal) {
  const baseline = new Map(index.entries);
  const stamps = new Map(index.stamps);
  const observed = new Map<string, BigIntStats>();
  const edits: FileEdit[] = [];
  let bytes = 0;
  async function visit(path: string, info: BigIntStats, parent: string): Promise<boolean> {
    signal.throwIfAborted();
    const previous = baseline.get(path);
    const file = path ? join(parent, basename(path)) : source;
    observed.set(path, info);
    if (info.isDirectory()) {
      if (path ? previous?.kind !== "directory" || previous.mode !== Number(info.mode & 0o1777n)
        : index.rootMode !== Number(info.mode & 0o1777n)) return false;
      await using directory = await open(file, noFollow | constants.O_DIRECTORY);
      if (!sameEntry(info, await directory.stat({ bigint: true }))) throw changed(path);
      const anchor = directoryListingPath(file, directory.fd);
      for (const bytes of (await readdir(anchor, { encoding: "buffer" })).sort(Buffer.compare)) {
        const child = decodePath(bytes, path);
        const name = path ? path + "/" + child : child;
        if (!baseline.has(name) || !await visit(name, lstatSync(join(anchor, child), { bigint: true }), anchor)) return false;
      }
      return true;
    }
    if (stamp(info) === stamps.get(path)) return true;
    if (!info.isFile() || previous?.kind !== "file" || previous.mode !== Number(info.mode & 0o1777n) ||
        info.size > 48n * 1024n || info.size > BigInt(192 * 1024 - bytes) || edits.length === 128) return false;
    await using fd = await open(file, noFollow);
    if (!sameEntry(info, await fd.stat({ bigint: true }))) throw changed(path);
    const data = await fd.readFile({ signal });
    if (BigInt(data.length) !== info.size || !sameEntry(info, await fd.stat({ bigint: true }))) throw changed(path);
    const sha256 = createHash("sha256").update(data).digest("hex");
    if (previous.sha256 !== sha256) {
      bytes += data.length;
      baseline.set(path, { ...previous, sha256, size: data.length });
      edits.push({ path, base64: data.toString("base64") });
    }
    return true;
  }
  if (!await visit("", root, source) || observed.size !== baseline.size + 1 ||
      Buffer.byteLength(JSON.stringify(edits)) > 256 * 1024) return;
  for (const [path, info] of observed) {
    signal.throwIfAborted();
    if (!sameEntry(info, lstatSync(join(source, path), { bigint: true }))) throw changed(path);
  }
  return { baseline, ...(edits.length && { edits }) };
}

export async function prepareGroupRoot(image: ContainerImage, source: string, signal: AbortSignal, home: string, incremental = false): Promise<{
  edits?: FileEdit[];
  prepared: PreparedArchive;
  baseline: ReadonlyMap<string, WorkspaceEntry>;
  digest: string;
}> {
  signal.throwIfAborted();
  const input = resolve(source);
  const root = await lstat(input, { bigint: true });
  if (!root.isDirectory()) throw new Error(`Workspace ${JSON.stringify(source)} needs a directory.`);
  const directory = await realpath(input);
  const cacheDir = await prospectivePath(resolve(home, "group-archives"));
  const baseCache = await prospectivePath(resolve(home, "image-archives"));
  const staging = await prospectivePath(stagingPath(home, "groups"));
  if ([staging, cacheDir, baseCache].some(path => contains(directory, path) || contains(path, directory))) {
    throw new Error("The group workspace and the staging directory or archive caches used to prepare it must not contain each other.");
  }
  let prepared: PreparedArchive | undefined;
  try {
    let snapshot;
    {
      await using base = await prepareImageArchive(image, signal, home);
      const owner = await workspaceOwner(base.archive, image.user, signal);
      const identity = (digest: string) => `fabric-group-root-v1:${image.identity}:${base.root.sha256}:${digest}`;
      const reference = `${image.reference} with workspace ${directory}`;
      const key = createHash("sha256").update(JSON.stringify(["workspace-index-v1", directory, identity(""), owner, image.platform])).digest("hex");
      const path = join(cacheDir, key + ".index");
      const index = incremental ? await loadIndex(path) : undefined;
      if (index) {
        const reuse = await reuseWorkspace(directory, root, index, signal);
        if (reuse) {
          const missing = new Error("Workspace base was evicted");
          prepared = await prepareContainerArchive(identity(index.digest), image.platform, reference,
            async () => { throw missing; }, { cacheDir, signal }).catch(error => {
              if (error !== missing) throw error;
              return undefined;
            });
          if (prepared) snapshot = { ...reuse, digest: snapshotDigest(root, owner, reuse.baseline) };
        }
      }
      if (!prepared) {
        const scratch = await mkdtemp(join(await stagingDirectory(home, "groups"), "workspace-"));
        try {
          const workspace = join(scratch, "workspace.tar");
          const { digest, baseline, observed } = await snapshotWorkspace(directory, root, workspace, owner, signal);
          prepared = await prepareContainerArchive(identity(digest), image.platform, reference,
            (_archive, file) => composeWorkspaceArchive(base.archive, workspace, file, signal), { cacheDir, signal });
          if (incremental) await saveIndex(path, { digest, rootMode: Number(root.mode & 0o1777n), entries: [...baseline],
            stamps: Array.from(observed, ([name, info]) => [name, stamp(info)]) });
          snapshot = { baseline, digest: incremental ? snapshotDigest(root, owner, baseline) : digest };
        } finally {
          await rm(scratch, { recursive: true, force: true });
        }
      }
      if (!snapshot || await realpath(input) !== directory) throw changed(source);
    }
    signal.throwIfAborted();
    return { prepared, ...snapshot };
  } catch (error) {
    await prepared?.[Symbol.asyncDispose]();
    signal.throwIfAborted();
    throw error;
  }
}
