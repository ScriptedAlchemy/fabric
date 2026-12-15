import { lstat, readdir, statfs } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { cachedImages, removeCachedImage } from "@fabric/guest/root-image";
import type { CachedImage } from "@fabric/guest/root-image";
import { fabricHome } from "@fabric/provider/provider-identity";
import { UsageError } from "./usage.ts";

const MiB = 1024 ** 2;
const day = 86_400_000;

function amount(value: string | undefined, fallback: number, label: string) {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n > 1_000_000_000) throw new UsageError(`${label} needs a nonnegative whole number.`);
  return n;
}

export function cachePolicy() {
  return {
    budgetMiB: amount(process.env.FABRIC_CACHE_MIB, 16384, "FABRIC_CACHE_MIB"),
    days: amount(process.env.FABRIC_CACHE_DAYS, 7, "FABRIC_CACHE_DAYS"),
  };
}

type Policy = ReturnType<typeof cachePolicy>;

function protectedImage(entry: CachedImage) {
  return entry.pinned || entry.busy;
}

function bytesOf(rows: { bytes: number }[]) {
  return rows.reduce((sum, row) => sum + row.bytes, 0);
}

export async function manageCache(home: string, policy: Policy, dryRun: boolean) {
  const entries = (await cachedImages(home)).sort((a, b) => a.built - b.built || a.key.localeCompare(b.key));
  const total = bytesOf(entries);
  // A locked entry can be in the middle of removal by another cleaner.
  // Charging it against the budget could evict a newer entry unnecessarily.
  const settled = total - bytesOf(entries.filter(entry => entry.busy));
  const now = Date.now();
  let reclaimable = 0, reclaimed = 0;
  const actions = [];
  for (const entry of entries) {
    if (protectedImage(entry)) continue;
    const expired = policy.days === 0 || (now - entry.built) / day >= policy.days;
    if (!expired && policy.budgetMiB && settled - reclaimable <= policy.budgetMiB * MiB) continue;
    // If a concurrent clean wins this entry, don't evict a newer one in its
    // place. Plan against the same inventory for previews and actual cleans.
    reclaimable += entry.bytes;
    const removed = !dryRun && await removeCachedImage(home, entry);
    if (dryRun || removed) reclaimed += entry.bytes;
    actions.push({ ...entry, reason: expired ? "expired" : "over budget", action: dryRun ? "would remove" : removed ? "removed" : "skipped" });
  }
  return { home, policy, total, reclaimed, reclaimable, protectedBytes: bytesOf(entries.filter(protectedImage)), entries, actions };
}

async function diskUsage(path: string, seen: Set<string>): Promise<number> {
  try {
    const info = await lstat(path, { bigint: true });
    const key = `${info.dev}:${info.ino}`;
    if (seen.has(key)) return 0;
    seen.add(key);
    let bytes = Number(info.blocks) * 512;
    if (info.isDirectory()) for (const name of await readdir(path)) bytes += await diskUsage(join(path, name), seen);
    return bytes;
  } catch (error) {
    if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return 0;
    throw error;
  }
}

async function available(path: string): Promise<number | undefined> {
  try {
    const disk = await statfs(path, { bigint: true });
    return Number(disk.bavail * disk.bsize);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT" && dirname(path) !== path) return available(dirname(path));
  }
}

export async function storageOverview(home = fabricHome()) {
  const cache = await manageCache(home, cachePolicy(), true);
  const seen = new Set<string>();
  const usage = [];
  const root = await lstat(home).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (root && !root.isDirectory()) throw new UsageError(`Storage needs a Fabric home directory, got ${home}.`);
  const names = root ? await readdir(home) : [];
  for (const name of names.sort()) {
    const path = join(home, name);
    const bytes = await diskUsage(path, seen);
    if (!bytes) continue;
    const owner = ["roots", "image-archives"].includes(name) ? "image cache" :
      ["fleet-roots", "work-disks"].includes(name) ? "provider" : /^jobs\.sqlite(?:-wal|-shm)?$/.test(name) ? "history" : "protected";
    // Everything outside verified idle entries stays protected, even when
    // the cache directories contain unknown files or unfinished builds.
    const idle = bytesOf(cache.entries.filter(entry => entry.kind === name && !protectedImage(entry)));
    const reclaimable = bytesOf(cache.actions.filter(entry => entry.kind === name));
    usage.push({ name, path, bytes, owner, reclaimable, protectedBytes: Math.max(0, bytes - idle) });
  }
  return { home, available: await available(home), policy: cache.policy, usage, total: bytesOf(usage), images: cache.entries,
    cacheBytes: cache.total, reclaimable: cache.reclaimable, protectedBytes: usage.reduce((sum, row) => sum + row.protectedBytes, 0) };
}

function size(bytes: number) {
  const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
  let index = 0;
  while (bytes >= 1024 && index < units.length - 1) {
    bytes /= 1024;
    index++;
  }
  return `${Number(bytes.toFixed(1))} ${units[index]}`;
}

function display(path: string) {
  return JSON.stringify(path).slice(1, -1);
}

function describe({ budgetMiB, days }: Policy) {
  const expiry = days ? `${days} ${days === 1 ? "day" : "days"} after build` : "immediate";
  return `Cache budget ${size(budgetMiB * MiB)} · expiry ${expiry}`;
}

function showStorage(overview: Awaited<ReturnType<typeof storageOverview>>) {
  const { home, total, available, policy, usage, protectedBytes, reclaimable } = overview;
  console.log(`${display(home)} · ${size(total)} on disk${available === undefined ? "" : ` · ${size(available)} available`}`);
  console.log(`${describe(policy)} · ${size(overview.cacheBytes)} in verified images`);
  for (const row of usage) {
    const details = [];
    if (row.reclaimable) details.push(`${size(row.reclaimable)} reclaimable`);
    if (row.protectedBytes) details.push(row.protectedBytes === row.bytes ? "protected" : `${size(row.protectedBytes)} protected`);
    const label = row.name === "environments" ? "environments and snapshots" : row.owner === "protected" ? "" : row.owner;
    console.log([size(row.bytes).padStart(11), display(row.path), label, ...details].filter(Boolean).join(" · "));
  }
  const retained = Math.max(0, total - reclaimable - protectedBytes);
  console.log(`${size(reclaimable)} reclaimable · ${size(retained)} kept by policy · ${size(protectedBytes)} protected`);
  console.log("Preview this policy with fabric clean --dry-run or all idle images with fabric clean --budget-mib 0 --dry-run.");
  if (usage.some(row => row.name === "environments")) console.log("Review environments and snapshots with fabric env list.");
}

function showClean(result: Awaited<ReturnType<typeof manageCache>>, dryRun: boolean) {
  const { home, policy, entries, actions, reclaimed, protectedBytes } = result;
  console.log(`${dryRun ? "Preview" : "Cleanup"} · ${display(home)} · ${size(result.total)} in verified images`);
  console.log(describe(policy));
  for (const item of actions) {
    const reason = item.action === "skipped" ? "changed or in use" : item.reason;
    console.log(`${item.action} · ${size(item.bytes)} · ${display(item.path)} · ${reason} · built ${new Date(item.built).toISOString().slice(0, 10)}`);
  }
  for (const item of entries.filter(protectedImage)) {
    console.log(`protected · ${size(item.bytes)} · ${display(item.path)} · ${item.busy ? "build lock" : "leased or shared"}`);
  }
  const retained = result.total - protectedBytes - result.reclaimable;
  console.log(`${size(reclaimed)} ${dryRun ? "reclaimable" : "removed"} · ${size(retained)} kept by policy · ${size(protectedBytes)} in protected images`);
  console.log("Provider data, environments, snapshots and unrecognized files stay untouched.");
  if (dryRun && actions.length) console.log(`Apply with fabric clean --budget-mib ${policy.budgetMiB} --older-than-days ${policy.days}`);
  else if (retained) console.log("Preview all idle images with fabric clean --budget-mib 0 --dry-run.");
  else console.log("Review all disk usage with fabric storage.");
}

export async function storageCommand(command: string, args: string[]) {
  const { values } = parseArgs({ args, options: { json: { type: "boolean" }, "dry-run": { type: "boolean" },
    "budget-mib": { type: "string" }, "older-than-days": { type: "string" } } });
  const home = fabricHome();
  if (command === "storage") {
    if (Object.keys(values).some(key => key !== "json")) throw new UsageError("Use fabric storage [--json].");
    const overview = await storageOverview(home);
    if (values.json) console.log(JSON.stringify(overview));
    else showStorage(overview);
    return 0;
  }
  if (command !== "clean") throw new UsageError("Use fabric storage or fabric clean.");
  const defaults = cachePolicy();
  const policy = { budgetMiB: amount(values["budget-mib"], defaults.budgetMiB, "--budget-mib"),
    days: amount(values["older-than-days"], defaults.days, "--older-than-days") };
  const result = await manageCache(home, policy, !!values["dry-run"]);
  if (values.json) console.log(JSON.stringify(result));
  else showClean(result, !!values["dry-run"]);
  return 0;
}
