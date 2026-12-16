import { randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import { decodeJsonText, parseExportName } from "@fabric/contract";
import { field } from "@fabric/contract/wire";
import { validPublicationId, withdrawExport } from "./share.ts";
import { stagingDirectory, stagingPath } from "./staging.ts";
import { UsageError } from "./usage.ts";

export type SpanScratch = { directory: string; identity: string; publicationId?: string };
export type SpanScratchOwner = { id: string; record(scratch: SpanScratch): Promise<void> };
export type SpanScratchCleanAction = { path: string; action: "would remove" | "removed" | "skipped"; reason?: string };
export type SpanScratchAutomaticOptions = { days: number; now?: number; timeoutMs?: number };
export type CleanSpanScratchOptions = { automatic?: SpanScratchAutomaticOptions };
type VerifiedSpanScratch = SpanScratch & { ownerMtimeMs: number };
type SpanRunEntry = { path: string; publicationId: string };
type SpanRunEntries = SpanRunEntry[] | { error: unknown };

const dayMs = 86_400_000;
const defaultScratchDays = 7;
const maxScratchDays = 1_000_000_000;
const automaticSweepTimeoutMs = 5_000;

export function parseSpanScratchDays(value: string | undefined = process.env.FABRIC_SCRATCH_DAYS) {
  if (value === undefined) return defaultScratchDays;
  if (!/^\d+$/.test(value)) throw new UsageError("FABRIC_SCRATCH_DAYS needs a nonnegative whole number of days.");
  const days = Number(value);
  if (!Number.isSafeInteger(days) || days > maxScratchDays) {
    throw new UsageError("FABRIC_SCRATCH_DAYS needs a nonnegative whole number of days.");
  }
  return days;
}
const scratchPrefix = (ownerId: string) => `span-${ownerId.replaceAll("-", "")}-`;
const scratchExport = (directory: string) => `span-tmp-${basename(directory).slice(5)}`;

export function parseSpanScratch(value: unknown, ownerId: string): SpanScratch | undefined {
  const directory = field(value, "directory"), identity = field(value, "identity");
  if (typeof directory !== "string" || !isAbsolute(directory) || directory !== normalize(directory)) return;
  const name = basename(directory), prefix = scratchPrefix(ownerId);
  const publicationId = field(value, "publicationId");
  if (publicationId !== undefined && !validPublicationId(publicationId)) return;
  if (name.startsWith(prefix) && /^[a-f0-9]{16}$/.test(name.slice(prefix.length)) &&
      typeof identity === "string" && /^\d+:\d+:-?\d+$/.test(identity)) return { directory, identity, ...(publicationId && { publicationId }) };
}

async function ifPresent<T>(operation: Promise<T>) {
  try { return await operation; }
  catch (error) { if (field(error, "code") !== "ENOENT") throw error; }
}

async function scratchIdentity(directory: string) {
  const info = await ifPresent(lstat(directory, { bigint: true }));
  if (!info) return;
  if (!info.isDirectory() || Number(info.uid) !== process.getuid?.() || info.mode & 0o077n) {
    throw new Error(`Span scratch is no longer a private directory at ${directory}.`);
  }
  return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
}

async function readSpanRunEntries(home: string): Promise<SpanRunEntries> {
  const staging = stagingPath(home, "span");
  try {
    if (!(await ifPresent(lstat(dirname(staging))))?.isDirectory() || !(await ifPresent(lstat(staging)))?.isDirectory()) return [];
    const entries = await readdir(staging, { withFileTypes: true });
    return entries.flatMap(entry => {
      if (!entry.isDirectory() || !entry.name.startsWith("span-run-")) return [];
      const publicationId = entry.name.slice("span-run-".length);
      return validPublicationId(publicationId) ? [{ path: join(staging, entry.name), publicationId }] : [];
    });
  } catch (error) {
    return { error };
  }
}

function expiredByOwnerMtime(scratch: VerifiedSpanScratch, options: SpanScratchAutomaticOptions, now: number) {
  const { days } = options;
  return days === 0 || now - scratch.ownerMtimeMs >= days * dayMs;
}

/** Withdraw the recorded publication and remove only its original, private scratch directory. */
export async function releaseSpanScratch(home: string, scratch: SpanScratch, signal?: AbortSignal) {
  const { directory, identity } = scratch;
  signal?.throwIfAborted();
  const stillOwned = async () => {
    const staging = await ifPresent(realpath(stagingPath(home, "span")));
    const current = await scratchIdentity(directory);
    if (staging === undefined && current === undefined) return false;
    if (staging !== dirname(directory)) throw new Error(`Span scratch staging changed for ${directory}.`);
    if (current === undefined) return false;
    if (current !== identity) throw new Error(`Span scratch was replaced at ${directory}.`);
    return true;
  };
  await stillOwned();
  await withdrawExport(home, scratchExport(directory), scratch.publicationId, signal);
  signal?.throwIfAborted();
  if (!signal?.aborted && await stillOwned()) await removeScratch(directory);
}

async function removeScratch(dir: string) {
  if (await rm(dir, { recursive: true, force: true }).then(() => true, () => false)) return;
  // A command can leave a directory without write or search permission, which blocks removal. Give it back first.
  const permit = async (path: string): Promise<void> => {
    if (!(await ifPresent(lstat(path)))?.isDirectory()) return;
    await chmod(path, 0o700);
    for (const entry of await readdir(path, { withFileTypes: true })) if (entry.isDirectory()) await permit(join(path, entry.name));
  };
  await permit(dir).catch(() => {});
  await rm(dir, { recursive: true, force: true });
}

export async function createSpanScratch(home: string, owner?: SpanScratchOwner) {
  if (!owner) {
    const automatic = { days: parseSpanScratchDays() };
    await cleanSpanScratch(home, false, { automatic }).catch(() => {});
  }
  const publicationId = randomUUID();
  const leaf = owner ? scratchPrefix(owner.id) + randomBytes(8).toString("hex") : "span-run-" + publicationId;
  const directory = join(await stagingDirectory(home, "span"), leaf);
  const name = parseExportName(scratchExport(directory));
  if (!name.ok) throw new Error("The span's /tmp export name is invalid.");
  await mkdir(directory, { mode: 0o700 });
  try {
    const identity = await scratchIdentity(directory);
    if (!identity) throw new Error(`Span scratch disappeared at ${directory}.`);
    const scratch = { directory, identity, publicationId };
    if (owner) await owner.record(scratch);
    else {
      // This file is outside shared/, the only directory visible to guests.
      await writeFile(join(directory, "owner"), JSON.stringify({ identity, publicationId, pid: process.pid }),
        { mode: 0o600, flag: "wx" });
    }
    return { scratch, name: name.value };
  } catch (error) {
    await removeScratch(directory);
    throw error;
  }
}

async function abandoned(directory: string, publicationId: string): Promise<VerifiedSpanScratch | undefined> {
  const identity = await scratchIdentity(directory);
  if (!identity) return;
  await using handle = await open(join(directory, "owner"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const info = await handle.stat();
  if (!info.isFile() || info.uid !== process.getuid?.() || info.nlink !== 1 || info.mode & 0o077 || info.size > 1024) return;
  const record = decodeJsonText(await handle.readFile("utf8"));
  if (!record.ok || field(record.value, "publicationId") !== publicationId || field(record.value, "identity") !== identity) return;
  const pid = field(record.value, "pid");
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return;
  // Permission failures and reused PIDs deliberately keep the directory protected.
  try { process.kill(pid, 0); }
  catch (error) {
    if (field(error, "code") === "ESRCH") return { directory, identity, publicationId, ownerMtimeMs: info.mtimeMs };
  }
}

/** Only independently owned spans use span-run-*. Environments recover through env stop. */
export async function cleanSpanScratch(home: string, dryRun: boolean, options: CleanSpanScratchOptions = {}) {
  const automatic = options.automatic;
  const signal = automatic ? AbortSignal.timeout(automatic.timeoutMs ?? automaticSweepTimeoutMs) : undefined;
  const actions: SpanScratchCleanAction[] = [];
  const staging = stagingPath(home, "span");
  const listed = await readSpanRunEntries(home);
  if ("error" in listed) {
    const reason = listed.error instanceof Error ? listed.error.message : String(listed.error);
    actions.push({ path: staging, action: "skipped", reason });
    return actions;
  }
  for (const { path, publicationId } of listed) {
    if (signal?.aborted) break;
    const scratch = await abandoned(path, publicationId).catch(() => undefined);
    if (!scratch) continue;
    if (automatic && !expiredByOwnerMtime(scratch, automatic, automatic.now ?? Date.now())) continue;
    try {
      if (!dryRun) await releaseSpanScratch(home, scratch, signal);
      actions.push({ path, action: dryRun ? "would remove" : "removed" });
    } catch (error) {
      actions.push({ path, action: "skipped", reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return actions;
}
