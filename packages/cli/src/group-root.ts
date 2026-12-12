import { createHash } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import type { BigIntStats } from "node:fs";
import { lstat, mkdtemp, open, readdir, readlink, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { field } from "@fabric/contract/wire";
import { archiveUser, composeWorkspaceArchive, prepareContainerArchive } from "@fabric/guest/root-image";
import type { PreparedArchive } from "@fabric/guest/root-image";
import { prepareImageArchive } from "./container-image.ts";
import type { ContainerImage } from "./container-image.ts";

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
  return { baseline, digest: digest.digest("hex") };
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

export async function prepareGroupRoot(image: ContainerImage, source: string, signal: AbortSignal, home: string): Promise<{
  prepared: PreparedArchive;
  baseline: ReadonlyMap<string, WorkspaceEntry>;
  digest: string;
}> {
  signal.throwIfAborted();
  const input = resolve(source);
  const root = await lstat(input, { bigint: true });
  if (!root.isDirectory()) throw new Error(`Workspace ${JSON.stringify(source)} needs a directory.`);
  const directory = await realpath(input);
  const temp = await realpath(tmpdir());
  const cacheDir = await prospectivePath(resolve(home, "group-archives"));
  const baseCache = await prospectivePath(resolve(home, "image-archives"));
  if ([temp, cacheDir, baseCache].some(path => contains(directory, path))) {
    throw new Error("The group workspace must not contain the temporary directory or archive caches used to prepare it.");
  }
  let prepared: PreparedArchive | undefined;
  try {
    let snapshot;
    {
      await using base = await prepareImageArchive(image, signal, home);
      const owner = await workspaceOwner(base.archive, image.user, signal);
      const staging = await mkdtemp(join(temp, "fabric-group-workspace-"));
      try {
        const workspace = join(staging, "workspace.tar");
        snapshot = await snapshotWorkspace(directory, root, workspace, owner, signal);
        if (await realpath(input) !== directory) throw changed(source);
        const identity = `fabric-group-root-v1:${image.identity}:${base.root.sha256}:${snapshot.digest}`;
        prepared = await prepareContainerArchive(identity, image.platform, `${image.reference} with workspace ${directory}`,
          archive => composeWorkspaceArchive(base.archive, workspace, archive, signal), { cacheDir, signal });
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
    }
    signal.throwIfAborted();
    return { prepared, ...snapshot };
  } catch (error) {
    await prepared?.[Symbol.asyncDispose]();
    signal.throwIfAborted();
    throw error;
  }
}
