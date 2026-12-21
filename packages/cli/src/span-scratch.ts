import { randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize, resolve } from "node:path";
import { decodeJsonText, parseExportName } from "@fabric/contract";
import { errorMessage, field } from "@fabric/contract/wire";
import { validPublicationId, withdrawExport } from "./share.ts";
import { requireStagingDisk, stagingDirectory, stagingPath } from "./staging.ts";
import { UsageError } from "./usage.ts";

export type SpanScratch = { directory: string; identity: string; parentIdentity?: string; publicationId?: string };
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
  const parentIdentity = field(value, "parentIdentity");
  if (parentIdentity !== undefined && (!publicationId || !validIdentity(parentIdentity))) return;
  if (name.startsWith(prefix) && /^[a-f0-9]{16}$/.test(name.slice(prefix.length)) &&
      validIdentity(identity)) return { directory, identity, ...(parentIdentity && { parentIdentity }), ...(publicationId && { publicationId }) };
}

function validIdentity(value: unknown): value is string {
  return typeof value === "string" && /^\d+:\d+:-?\d+$/.test(value);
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

/** Where an operator places Span scratch, as a directory or as a link to one on a data volume. Absent, it stays in staging. */
export const spanScratchPath = (home: string) => join(resolve(home), "span-scratch");

/** Every location that can hold this home's Span scratch. Placement can change while spans run in the other one. */
const scratchLocations = (home: string) => [spanScratchPath(home), stagingPath(home, "span")];

/** The real directory at a location, or undefined where nothing is. A link to a missing directory is an error: its volume may be unmounted. */
async function scratchLocation(path: string) {
  if (!await ifPresent(lstat(path))) return;
  const real = await ifPresent(realpath(path));
  if (!real) throw new UsageError(`Span scratch at ${path} links to a directory that is not there. Mount its volume or replace the link.`);
  await scratchParentIdentity(real, path);
  return real;
}

async function scratchParentIdentity(real: string, shown = real) {
  const info = await lstat(real, { bigint: true });
  if (!info.isDirectory()) throw new UsageError(`Span scratch at ${shown} is not a directory.`);
  if (Number(info.uid) !== process.getuid?.() || info.mode & 0o022n) {
    throw new UsageError(`Span scratch at ${shown} must belong to you and be writable only by you.`);
  }
  return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
}

async function scratchParent(home: string) {
  const placed = spanScratchPath(home);
  const real = await scratchLocation(placed);
  if (!real) return stagingDirectory(home, "span");
  await requireStagingDisk(real, placed, `Point ${placed} at a directory on a local disk.`);
  return real;
}

async function readSpanRunEntries(location: string): Promise<SpanRunEntries> {
  try {
    const staging = await scratchLocation(location);
    if (!staging) return [];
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
  const { directory, identity, parentIdentity, publicationId } = scratch;
  const parent = dirname(directory);
  signal?.throwIfAborted();
  const stillOwned = async () => {
    if (parentIdentity) {
      if (await realpath(parent) !== parent || await scratchParentIdentity(parent) !== parentIdentity) {
        throw new Error(`Span scratch staging changed for ${directory}.`);
      }
    } else {
      const locations = await Promise.all(scratchLocations(home).map(path => ifPresent(realpath(path))));
      if (!locations.includes(parent)) {
        if (locations.every(path => path === undefined) && !await ifPresent(lstat(directory))) return false;
        throw new Error(`Span scratch staging changed for ${directory}.`);
      }
      await scratchParentIdentity(parent);
    }
    const current = await scratchIdentity(directory);
    if (current === undefined) return false;
    if (current !== identity) throw new Error(`Span scratch was replaced at ${directory}.`);
    return true;
  };
  // Older records may lack a publication ID. Verify their path before withdrawing by name.
  // A recorded publication can be withdrawn even if the scratch volume is gone.
  if (!parentIdentity) await stillOwned();
  await withdrawExport(home, scratchExport(directory), publicationId, signal);
  signal?.throwIfAborted();
  if (await stillOwned()) {
    signal?.throwIfAborted();
    await removeScratch(directory);
  }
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
  const automatic = owner ? undefined : { days: parseSpanScratchDays() };
  const parent = await scratchParent(home);
  const parentIdentity = await scratchParentIdentity(parent);
  if (automatic) {
    await cleanSpanScratch(home, false, { automatic }).catch(() => {});
  }
  const publicationId = randomUUID();
  const leaf = owner ? scratchPrefix(owner.id) + randomBytes(8).toString("hex") : "span-run-" + publicationId;
  if (await realpath(parent) !== parent || await scratchParentIdentity(parent) !== parentIdentity) {
    throw new Error(`Span scratch staging changed at ${parent}.`);
  }
  const directory = join(parent, leaf);
  const name = parseExportName(scratchExport(directory));
  if (!name.ok) throw new Error("The span's /tmp export name is invalid.");
  await mkdir(directory, { mode: 0o700 });
  try {
    const identity = await scratchIdentity(directory);
    if (!identity) throw new Error(`Span scratch disappeared at ${directory}.`);
    const scratch = { directory, identity, parentIdentity, publicationId };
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
  // Both locations can name one directory.
  const found = new Map<string, SpanRunEntry>();
  for (const location of scratchLocations(home)) {
    const listed = await readSpanRunEntries(location);
    if ("error" in listed) {
      actions.push({ path: location, action: "skipped", reason: errorMessage(listed.error) });
      continue;
    }
    for (const entry of listed) found.set(entry.path, entry);
  }
  for (const { path, publicationId } of found.values()) {
    if (signal?.aborted) break;
    const scratch = await abandoned(path, publicationId).catch(() => undefined);
    if (!scratch) continue;
    if (automatic && !expiredByOwnerMtime(scratch, automatic, automatic.now ?? Date.now())) continue;
    try {
      if (!dryRun) await releaseSpanScratch(home, scratch, signal);
      actions.push({ path, action: dryRun ? "would remove" : "removed" });
    } catch (error) {
      actions.push({ path, action: "skipped", reason: errorMessage(error) });
    }
  }
  return actions;
}
