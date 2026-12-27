import { createHash, randomUUID } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import type { BigIntStats } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, open, readdir, readlink, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { FrozenEntry, FrozenInput } from "./check-inputs.ts";
import { removeTree } from "./environment-store.ts";
import { publishOutputs } from "./frozen-check.ts";
import type { JobContext } from "./jobs.ts";
import type { Command } from "./local.ts";
import { withdrawalConfirmed } from "./share.ts";
import { gitBlobs, projectGitFiles } from "./git-workspace.ts";
import { stagingScratch } from "./staging.ts";
import { padding, tarEntry, zeros } from "./tar.ts";
import { UsageError } from "./usage.ts";

/** Where a copied run's guest finds the archive, and the declared outputs it hands back. */
export const copyArchiveAt = "/fabric-project";
export const copyOutputsAt = "/fabric-outputs";

export interface ProjectCopy {
  /** Holds project.tar and the list of declared outputs. Exported read-only. */
  readonly archiveDirectory: string;
  /** Receives declared outputs. Exported read-write. */
  readonly outputsDirectory: string;
  /** The project's own Git directory, which the guest mounts read-only instead of copying its history. */
  readonly gitDirectory: string | undefined;
  readonly outputs: readonly string[];
  readonly input: FrozenInput;
  readonly entries: readonly FrozenEntry[];
  readonly stagedMs: number;
  /** One publication ID for each export, so that their withdrawal can be confirmed after a failure. */
  readonly publications: { readonly archive: string; readonly git: string; readonly outputs: string };
  discard(): Promise<void>;
}

const root = { uid: 0, gid: 0 };
const noFollow = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

function sameEntry(before: BigIntStats, after: BigIntStats) {
  return before.dev === after.dev && before.ino === after.ino && before.mode === after.mode && before.size === after.size &&
    before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}

function changed(path: string) {
  return new UsageError(`${path} changed while Fabric copied the project. Keep the project quiescent until the guest starts, or pass --live.`);
}

/** Every directory a copy skips when the project is not a Git working tree. Git projects follow their ignore rules. */
const skipped = new Set([".git", "node_modules"]);

async function walk(directory: string, prefix: string, signal: AbortSignal): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(join(directory, prefix), { withFileTypes: true })) {
    signal.throwIfAborted();
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (!entry.isDirectory()) found.push(path);
    else if (!skipped.has(entry.name)) found.push(...await walk(directory, path, signal));
  }
  return found;
}

type Loaded =
  | { kind: "missing" }
  | { kind: "symlink"; target: Buffer }
  | { kind: "tree" }
  | { kind: "file"; mode: number; size: number; data: Buffer }
  | { kind: "large"; mode: number; size: number; handle: FileHandle; info: BigIntStats };

/** Files up to this size are read ahead whole. Larger ones are streamed in turn. */
const readAhead = 4 << 20;
const window = 32;

async function load(file: string): Promise<Loaded> {
  let handle;
  try { handle = await open(file, noFollow); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP") return { kind: "symlink", target: await readlink(file, { encoding: "buffer" }) };
    // Git still lists a tracked file the working tree has deleted.
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing" };
    throw error;
  }
  let keep = false;
  try {
    const info = await handle.stat({ bigint: true });
    const mode = Number(info.mode & 0o7777n), size = Number(info.size);
    // Git lists a submodule or a nested repository as one path. It answers for its own files.
    if (info.isDirectory()) return { kind: "tree" };
    if (!info.isFile()) throw new UsageError(`Cannot copy special file ${file}. Remove it or pass --live.`);
    if (size > readAhead) {
      keep = true;
      return { kind: "large", mode, size, handle, info };
    }
    const data = Buffer.allocUnsafe(size);
    for (let at = 0; at < size;) {
      const { bytesRead } = await handle.read(data, at, size - at, at);
      if (!bytesRead) throw changed(file);
      at += bytesRead;
    }
    if (!sameEntry(info, await handle.stat({ bigint: true }))) throw changed(file);
    return { kind: "file", mode, size, data };
  } finally { if (!keep) await handle.close(); }
}

function* fileEntry(entries: FrozenEntry[], path: string, mode: number, data: Buffer) {
  entries.push({ path, type: "file", mode, size: data.length, sha256: createHash("sha256").update(data).digest("hex") });
  yield* tarEntry(path, "0", mode, data.length, root);
  yield data;
  yield padding(data.length);
}

function* symlinkEntry(entries: FrozenEntry[], path: string, target: Buffer) {
  entries.push({ path, type: "symlink", target: target.toString() });
  yield* tarEntry(path, "2", 0o777, 0, root, target);
}

/** Read files from disk ahead of the archive in a bounded window, keeping their order. */
async function* fromDisk(project: string, paths: readonly string[], entries: FrozenEntry[], signal: AbortSignal): AsyncGenerator<Buffer> {
  const pending: { path: string; loaded: Promise<Loaded> }[] = [];
  let next = 0;
  try {
    while (next < paths.length || pending.length) {
      while (next < paths.length && pending.length < window) {
        const path = paths[next++]!, loaded = load(join(project, path));
        loaded.catch(() => {});
        pending.push({ path, loaded });
      }
      signal.throwIfAborted();
      const { path, loaded } = pending.shift()!;
      const item = await loaded;
      if (item.kind === "missing") continue;
      if (item.kind === "tree") yield* tree(project, path, entries, signal);
      else if (item.kind === "symlink") yield* symlinkEntry(entries, path, item.target);
      else if (item.kind === "file") yield* fileEntry(entries, path, item.mode, item.data);
      else {
        await using handle = item.handle;
        yield* tarEntry(path, "0", item.mode, item.size, root);
        const hash = createHash("sha256");
        let read = 0;
        for await (const chunk of handle.createReadStream({ end: item.size - 1, autoClose: false, highWaterMark: 1 << 20, signal }) as AsyncIterable<Buffer>) {
          read += chunk.length;
          hash.update(chunk);
          yield chunk;
        }
        if (read !== item.size || !sameEntry(item.info, await handle.stat({ bigint: true }))) throw changed(join(project, path));
        entries.push({ path, type: "file", mode: item.mode, size: item.size, sha256: hash.digest("hex") });
        yield padding(item.size);
      }
    }
  } finally {
    for (const { loaded } of pending) {
      const item = await loaded.catch(() => undefined);
      if (item?.kind === "large") await item.handle.close();
    }
  }
}

/**
 * The files of the tree at `prefix`. Git streams the staged content of unchanged tracked files from its object store,
 * which is much faster than opening each one, and the rest come from disk. Outside Git every file comes from disk.
 */
async function* tree(project: string, prefix: string, entries: FrozenEntry[], signal: AbortSignal, excluded?: ReadonlySet<string>): AsyncGenerator<Buffer> {
  const base = prefix ? join(project, prefix) : project;
  const relative = (path: string) => (prefix ? `${prefix}/${path}` : path).replace(/\/$/, "");
  const wanted = (path: string) => !excluded?.has(path);
  const files = await projectGitFiles(base, signal);
  if (!files) {
    yield* fromDisk(project, (await walk(base, "", signal)).map(relative).filter(wanted), entries, signal);
    return;
  }
  const blobs = files.blobs.map(blob => ({ ...blob, path: relative(blob.path) })).filter(blob => wanted(blob.path));
  let index = 0;
  for await (const data of gitBlobs(base, blobs.map(blob => blob.oid), signal)) {
    const { path, mode } = blobs[index++]!;
    if (mode === 0o120000) yield* symlinkEntry(entries, path, data);
    else yield* fileEntry(entries, path, mode & 0o777, data);
  }
  yield* fromDisk(project, files.disk.map(relative).filter(wanted), entries, signal);
}

/** Every directory above a relative path, outermost first. */
const parents = (path: string) => path.split("/").slice(0, -1).map((_, index, parts) => parts.slice(0, index + 1).join("/"));

/** The archive in megabyte writes, closed by the two zero blocks that end a tar. */
async function* batched(chunks: AsyncIterable<Buffer>) {
  let held: Buffer[] = [], bytes = 0;
  for await (const chunk of chunks) {
    held.push(chunk);
    bytes += chunk.length;
    if (bytes < 1 << 20) continue;
    yield Buffer.concat(held, bytes);
    held = [];
    bytes = 0;
  }
  yield Buffer.concat([...held, zeros]);
}

/**
 * Write the project's files into one uncompressed tar in private staging, for a guest to unpack onto its own disk.
 * A Git project contributes its tracked and unignored files; any other directory everything but node_modules.
 * Declared outputs are left out so that a result the command did not produce cannot be published.
 */
export async function stageProjectCopy(home: string, project: string, outputs: readonly string[], signal: AbortSignal, parent?: string): Promise<ProjectCopy> {
  const started = performance.now();
  const scratch = parent ? await mkdtemp(join(parent, "copy-")) : await stagingScratch(home, "project-copy");
  const discard = () => removeTree(scratch);
  try {
    const archiveDirectory = join(scratch, "archive"), outputsDirectory = join(scratch, "outputs");
    // Only this user can enter the scratch directory above. On a live Span the job is another user to these files.
    await mkdir(archiveDirectory);
    await chmod(archiveDirectory, 0o755);
    for (const folder of ["", ...outputs.flatMap(parents)]) {
      const directory = join(outputsDirectory, folder);
      await mkdir(directory, { recursive: true });
      await chmod(directory, 0o777);
    }
    const dotGit = await lstat(join(project, ".git")).catch(() => undefined);
    const entries: FrozenEntry[] = [];
    async function* contents() {
      // A linked worktree's .git file names a Git directory outside the project. The copy keeps the pointer.
      if (dotGit?.isFile()) yield* fromDisk(project, [".git"], entries, signal);
      yield* tree(project, "", entries, signal, new Set(outputs));
    }
    await pipeline(batched(contents()), createWriteStream(join(archiveDirectory, "project.tar"), { flags: "wx", mode: 0o644 }), { signal });
    await writeFile(join(archiveDirectory, "outputs"), outputs.map(path => path + "\n").join(""), { flag: "wx", mode: 0o644 });
    const digest = createHash("sha256");
    for (const entry of entries) digest.update(JSON.stringify(entry) + "\n");
    const files = entries.filter(entry => entry.type === "file");
    const input: FrozenInput = {
      kind: dotGit ? "git" : "directory", source: project, digest: digest.digest("hex"), files: files.length,
      bytes: files.reduce((sum, entry) => sum + entry.size, 0), roots: [],
    };
    return {
      archiveDirectory, outputsDirectory, gitDirectory: dotGit?.isDirectory() ? join(project, ".git") : undefined, outputs, input, entries,
      stagedMs: Math.round(performance.now() - started), publications: { archive: randomUUID(), git: randomUUID(), outputs: randomUUID() }, discard,
    };
  } catch (error) {
    await discard();
    throw error;
  }
}

// Runs in the guest before the command. It unpacks the copy onto the guest's own disk, which is where /workspace lives
// outside any mount, then runs the command there. With declared outputs it hands them back after a successful exit.
const prelude = `cwd=$1
shift
mkdir -p /workspace 2>/dev/null && test -w /workspace || { echo "fabric: this guest user cannot create /workspace for the project copy. Pass --live or --user root." >&2; exit 125; }
source=${copyArchiveAt}/project.tar
block=1048576
copy_ranges() {
  part=$(( (size + 8 * block - 1) / (8 * block) ))
  pids= failed=
  for i in 0 1 2 3 4 5 6 7; do
    [ $((i * part * block)) -lt "$size" ] || break
    dd if="$source" of="$archive" bs=$block iflag=fullblock skip=$((i * part)) seek=$((i * part)) count=$part conv=notrunc 2>/dev/null &
    pids="$pids $!"
  done
  for pid in $pids; do wait "$pid" || failed=1; done
  test -z "$failed" && test "$(stat -c %s "$archive")" -eq "$size"
}
unpack() {
  size=$(stat -c %s "$source") || return 1
  if [ "$size" -le "$block" ] || [ ! -w /var/tmp ]; then
    tar -xf "$source" -C /workspace
    return
  fi
  archive=$(mktemp /var/tmp/fabric-copy.XXXXXX) || return 1
  result=0
  copy_ranges && tar -xf "$archive" -C /workspace || result=1
  rm -f "$archive"
  return "$result"
}
unpack || { echo "fabric: could not unpack the project copy into /workspace." >&2; exit 125; }
cd "$cwd"
test -s ${copyArchiveAt}/outputs || exec "$@"
status=0
"$@" || status=$?
test "$status" -eq 0 || exit "$status"
while IFS= read -r output; do
  test -f "/workspace/$output" && test ! -L "/workspace/$output" || continue
  mkdir -p "${copyOutputsAt}/$(dirname "$output")"
  cp "/workspace/$output" "${copyOutputsAt}/$output"
done < ${copyArchiveAt}/outputs`;

/** The command a copied run starts, from the guest's root directory, so that `cwd` can lie inside the copy. */
export function copiedCommand(command: readonly string[], cwd: string): Command {
  return ["/bin/sh", "-ec", prelude, "fabric", cwd, ...command];
}

/** Let guest Git read the project's Git directory, which a host user owns, at /workspace. */
export function gitTrust(env: Readonly<Record<string, string>> | undefined) {
  const count = Number(env?.GIT_CONFIG_COUNT ?? 0);
  const at = Number.isSafeInteger(count) && count >= 0 ? count : 0;
  return { ...env, GIT_CONFIG_COUNT: String(at + 1), [`GIT_CONFIG_KEY_${at}`]: "safe.directory", [`GIT_CONFIG_VALUE_${at}`]: "/workspace" };
}

/**
 * Run `run` on a copy of `project` staged while the fleet opens. After a zero exit the declared outputs are published to
 * the job's artifacts. `parent` holds the copy instead of private staging, for a live Span that already exports it. The
 * copy is removed unless the provider cannot confirm that its exports were withdrawn.
 */
export async function runOnCopy(home: string, project: string, outputs: readonly string[], job: Pick<JobContext, "id" | "update">,
  report: (line: string) => void, signal: AbortSignal, run: (staging: Promise<ProjectCopy>) => Promise<number>, parent?: string) {
  // A run refused before it needs the copy stops the copy too.
  const refused = new AbortController();
  const staging = stageProjectCopy(home, project, outputs, AbortSignal.any([signal, refused.signal]), parent);
  staging.catch(() => {});
  let status;
  try { status = await run(staging); }
  catch (error) {
    refused.abort();
    const stage = await staging.catch(() => undefined);
    if (stage) {
      const name = "project-" + job.id, { archive, git, outputs: out } = stage.publications;
      const confirmed = await Promise.all([withdrawalConfirmed(home, name, archive),
        !stage.gitDirectory || withdrawalConfirmed(home, name + "-git", git), !stage.outputs.length || withdrawalConfirmed(home, name + "-out", out)]);
      if (confirmed.every(Boolean)) await stage.discard();
      else report(`fabric: kept ${dirname(stage.archiveDirectory)} because its exports could not be confirmed withdrawn.`);
    }
    throw error;
  }
  const stage = await staging;
  try {
    if (status !== 0) return status;
    const published = outputs.length
      ? await publishOutputs(home, job.id, { workspace: stage.outputsDirectory, input: stage.input, entries: stage.entries }, outputs, signal) : undefined;
    if (published?.problems.length) {
      job.update({ verification: { status: "incomplete", problems: published.problems, frozen: stage.input } });
      throw new Error(`The command exited 0 but its declared outputs were not published: ${published.problems.join("; ")}.`);
    }
    job.update({ verification: { status: "verified", before: { roots: [], artifacts: [] }, problems: [], frozen: stage.input,
      ...published?.artifacts && { artifacts: published.artifacts } } });
    if (published?.artifacts) report(`fabric: published ${outputs.length} outputs to ${published.artifacts.directory}`);
    return status;
  } finally { await stage.discard(); }
}
