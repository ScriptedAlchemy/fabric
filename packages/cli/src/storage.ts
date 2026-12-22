import { lstat, readdir, realpath, statfs } from "node:fs/promises";
import { field } from "@fabric/contract/wire";
import { dirname, join, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { cachedImages, removeCachedImage } from "@fabric/guest/root-image";
import type { CachedImage } from "@fabric/guest/root-image";
import { fabricHome, machineDirectory, recordedHomes } from "@fabric/provider/provider-identity";
import { providerAnswers } from "./control-socket.ts";
import { diskUsage, ifReadable, skippedPath } from "./disk-usage.ts";
import { environmentName, readRecord } from "./environment-store.ts";
import { cleanStores, type StoreAction } from "./host-store.ts";
import { UsageError } from "./usage.ts";
import { cleanSpanScratch, spanScratchPath } from "./span-scratch.ts";

const MiB = 1024 ** 2;
const day = 86_400_000;

function amount(value: string | undefined, fallback: number, label: string) {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n > 1_000_000_000) throw new UsageError(`${label} needs a nonnegative whole number.`);
  return n;
}

export function cachePolicy(flags: { "budget-mib"?: string; "older-than-days"?: string } = {}) {
  // Validate environment defaults only when their corresponding explicit flag is absent.
  const budget = flags["budget-mib"] !== undefined
    ? amount(flags["budget-mib"], 16384, "--budget-mib")
    : amount(process.env.FABRIC_CACHE_MIB, 16384, "FABRIC_CACHE_MIB");
  const days = flags["older-than-days"] !== undefined
    ? amount(flags["older-than-days"], 7, "--older-than-days")
    : amount(process.env.FABRIC_CACHE_DAYS, 7, "FABRIC_CACHE_DAYS");
  return { budgetMiB: budget, days };
}

type Policy = ReturnType<typeof cachePolicy>;

async function realHome(home: string) {
  const path = await realpath(home).catch(error => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!path) return resolve(home);
  const info = await lstat(path);
  if (!info.isDirectory()) throw new UsageError(`Storage needs a Fabric home directory, got ${home}.`);
  if (process.getuid && info.uid !== process.getuid() || info.mode & 0o022) {
    throw new UsageError(`Fabric home must belong to you and be writable only by you at ${path}.`);
  }
  return path;
}

function protectedImage(entry: CachedImage) {
  return entry.pinned || entry.busy;
}

function bytesOf(rows: { bytes: number }[]) {
  return rows.reduce((sum, row) => sum + row.bytes, 0);
}

export async function manageCache(home: string, policy: Policy, dryRun: boolean) {
  const resolvedHome = await realHome(home);
  const unreadable = new Set<string>();
  // Removing abandoned builds first can bring ordinary images back under budget.
  const entries = (await cachedImages(resolvedHome, path => unreadable.add(path))).sort((a, b) =>
    Number(!!b.artifact) - Number(!!a.artifact) || a.built - b.built || a.path.localeCompare(b.path));
  const total = bytesOf(entries);
  // A locked entry can be in the middle of removal by another cleaner.
  // Charging it against the budget could evict a newer entry unnecessarily.
  const settled = total - bytesOf(entries.filter(entry => entry.busy));
  const now = Date.now();
  let reclaimable = 0, reclaimed = 0;
  const actions: Array<CachedImage & { reason: string; action: "would remove" | "removed" | "skipped" }> = [];
  for (const entry of entries) {
    if (protectedImage(entry)) continue;
    const expired = policy.days === 0 || (now - entry.built) / day >= policy.days;
    if (!entry.artifact && !expired && policy.budgetMiB && settled - reclaimable <= policy.budgetMiB * MiB) continue;
    // If a concurrent clean wins this entry, don't evict a newer one in its
    // place. Plan against the same inventory for previews and actual cleans.
    reclaimable += entry.bytes;
    const removed = !dryRun && await removeCachedImage(resolvedHome, entry);
    if (dryRun || removed) reclaimed += entry.bytes;
    actions.push({ ...entry, reason: entry.artifact ? "abandoned" : expired ? "expired" : "over budget",
      action: dryRun ? "would remove" : removed ? "removed" : "skipped" });
  }
  const unreadablePaths = [...unreadable].sort();
  return { home: resolvedHome, policy, total, reclaimed, reclaimable, protectedBytes: bytesOf(entries.filter(protectedImage)),
    entries, actions, unreadablePaths, incomplete: unreadablePaths.length > 0 };
}

export interface StorageEnvironment {
  kind: "environment" | "snapshot";
  name: string;
  bytes: number;
  incomplete: boolean;
}

interface EnvironmentInventory {
  rows: StorageEnvironment[];
  bytes: number;
}

function permissionError(error: unknown) {
  const code = field(error, "code");
  return code === "EACCES" || code === "EPERM";
}

async function environmentRows(
  directory: string,
  seen: Set<string>,
  unreadable: Set<string>,
): Promise<EnvironmentInventory> {
  const childBytes = new Map<string, number>();
  const bytes = await diskUsage(directory, seen, unreadable, (name, child) => {
    childBytes.set(name, child);
  });
  const rows: StorageEnvironment[] = [];
  for (const entry of [...childBytes.keys()].sort()) {
    const kind = entry.startsWith("environment-") ? "environment" : entry.startsWith("snapshot-") ? "snapshot" : undefined;
    if (!kind) continue;
    let name: string;
    try {
      name = environmentName(entry.slice(kind.length + 1));
    } catch {
      continue;
    }
    const path = join(directory, entry);
    const entryBytes = childBytes.get(entry) ?? 0;
    const addRow = (rowKind: typeof kind, rowName: string) => {
      const incomplete = [...unreadable].some(item => item === path || item.startsWith(path + "/"));
      rows.push({ kind: rowKind, name: rowName, bytes: entryBytes, incomplete });
    };
    const directoryInfo = await lstat(path).catch(error => {
      if (permissionError(error)) {
        skippedPath(error, path, unreadable);
        addRow(kind, name);
      } else skippedPath(error, path, unreadable);
      return undefined;
    });
    if (!directoryInfo || directoryInfo.isSymbolicLink() || !directoryInfo.isDirectory()) continue;
    const manifest = join(path, "environment.json");
    const manifestInfo = await lstat(manifest).catch(error => {
      if (permissionError(error)) {
        skippedPath(error, manifest, unreadable);
        addRow(kind, name);
      } else skippedPath(error, manifest, unreadable);
      return undefined;
    });
    if (!manifestInfo || manifestInfo.isSymbolicLink() || !manifestInfo.isFile()) continue;
    try {
      const record = await readRecord(path);
      addRow(record.kind, record.name);
    } catch (error) {
      const code = field(error, "code");
      if (permissionError(error)) {
        skippedPath(error, manifest, unreadable);
        addRow(kind, name);
      } else if (code !== undefined && code !== null) {
        // System errors follow the same policy as the directory walk:
        // missing entries are ignored and unexpected errors propagate.
        skippedPath(error, manifest, unreadable);
      }
      // Malformed records have no system error code and stay omitted from
      // named rows; their bytes remain in the walked parent total.
    }
  }
  rows.sort((a, b) => a.name.localeCompare(b.name) || a.kind.localeCompare(b.kind));
  return { rows, bytes };
}

async function environmentInventory(
  directory: string,
  seen: Set<string>,
  unreadable: Set<string>,
): Promise<EnvironmentInventory | undefined> {
  const info = await lstat(directory).catch(error => {
    skippedPath(error, directory, unreadable);
    return undefined;
  });
  if (!info?.isDirectory()) return undefined;
  return environmentRows(directory, seen, unreadable);
}

async function available(path: string): Promise<number | undefined> {
  try {
    const disk = await statfs(path, { bigint: true });
    return Number(disk.bavail * disk.bsize);
  } catch (error) {
    if (field(error, "code") === "ENOENT" && dirname(path) !== path) return available(dirname(path));
  }
}

/** The other homes on this machine that Fabric used as this user. Read only: removing one is the operator's choice. */
async function otherHomes(home: string, unreadable: Set<string>) {
  const homes = [];
  for (const { path, used } of await recordedHomes()) {
    // Homes inside this one are counted in it, such as those of a benchmark's providers in staging.
    if (path === home || path.startsWith(home + sep) || !await ifReadable(path, unreadable, lstat(path))) continue;
    homes.push({ path, used, bytes: await diskUsage(path, new Set(), unreadable), running: await providerAnswers(path) });
  }
  return homes.sort((a, b) => a.path.localeCompare(b.path));
}

export async function storageOverview(home = fabricHome()) {
  const cache = await manageCache(home, cachePolicy(), true);
  const resolvedHome = cache.home;
  const seen = new Set<string>();
  const unreadable = new Set(cache.unreadablePaths);
  const incompleteAt = (path: string) => [...unreadable].some(item => item === path || item.startsWith(path + "/"));
  const stores = await cleanStores(resolvedHome, true, unreadable);
  const usage = [];
  let environments: StorageEnvironment[] = [];
  const names = await readdir(resolvedHome).catch(error => {
    skippedPath(error, resolvedHome, unreadable);
    return [];
  });
  // Attribute hard links to the cache before counting other categories.
  const imageCaches = ["roots", "image-archives", "group-archives"];
  const priority = (name: string) => Number(!imageCaches.includes(name));
  for (const name of names.sort((a, b) => priority(a) - priority(b) || a.localeCompare(b))) {
    const located = join(resolvedHome, name);
    // Span scratch can link to a data volume. Report what it holds there.
    const path = located === spanScratchPath(resolvedHome) ? await realpath(located).catch(() => located) : located;
    if (name === "environments") {
      const inventory = await environmentInventory(path, seen, unreadable);
      if (!inventory) {
        const bytes = await diskUsage(path, seen, unreadable);
        const incomplete = incompleteAt(path);
        if (!bytes && !incomplete) continue;
        usage.push({ name, path, bytes, owner: "protected", incomplete, reclaimable: 0, protectedBytes: bytes });
        continue;
      }
      environments = inventory.rows;
      const bytes = inventory.bytes;
      const incomplete = incompleteAt(path);
      if (!bytes && !incomplete) continue;
      usage.push({ name, path, bytes, owner: "environments and snapshots", incomplete, reclaimable: 0, protectedBytes: bytes });
      continue;
    }
    const bytes = await diskUsage(path, seen, unreadable);
    const incomplete = incompleteAt(path);
    if (!bytes && !incomplete) continue;
    const owner = imageCaches.includes(name) ? "image cache" :
      name === "work-disks" ? "guest work disks" :
      name === "span-scratch" ? "Span scratch" :
      name === "fleet-roots" ? "provider" :
      name === "staging" ? "staging" :
      name === "builds" ? "running builds" :
      name === "root-digests" ? "archive digests" :
      name === "image-documents" ? "image manifests" :
      /^jobs\.sqlite(?:-wal|-shm)?$/.test(name) ? "history" : "protected";
    // Everything outside verified idle entries stays protected, even when
    // the cache directories contain unknown files or unfinished builds.
    const idle = bytesOf(cache.entries.filter(entry => entry.kind === name && !protectedImage(entry)));
    const unused = bytesOf(stores.filter(item => item.store.split("/")[0] === name || item.path === path));
    const reclaimable = bytesOf(cache.actions.filter(entry => entry.kind === name)) + unused;
    usage.push({ name, path, bytes, owner, incomplete,
      reclaimable, protectedBytes: Math.max(0, bytes - idle - unused) });
  }
  const machine = machineDirectory();
  const machineBytes = await diskUsage(machine, seen, unreadable);
  if (machineBytes) {
    usage.push({ name: "machine", path: machine, bytes: machineBytes, owner: "shared by this machine's providers", protectedBytes: 0,
      incomplete: incompleteAt(machine),
      reclaimable: bytesOf(stores.filter(item => item.store.startsWith("machine/"))) });
  }
  usage.sort((a, b) => a.name.localeCompare(b.name));
  const homes = await otherHomes(resolvedHome, unreadable);
  const unreadablePaths = [...unreadable].sort();
  return { home: resolvedHome, homes, available: await available(resolvedHome), policy: cache.policy, usage, total: bytesOf(usage),
    environments,
    images: cache.entries, cacheBytes: cache.total, reclaimable: cache.reclaimable + bytesOf(stores),
    protectedBytes: usage.reduce((sum, row) => sum + row.protectedBytes, 0),
    unreadablePaths, incomplete: unreadablePaths.length > 0 };
}

export function size(bytes: number) {
  const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
  let index = 0;
  while (bytes >= 1024 && index < units.length - 1) {
    bytes /= 1024;
    index++;
  }
  return `${Number(bytes.toFixed(1))} ${units[index]}`;
}

export function display(path: string) {
  return JSON.stringify(path).slice(1, -1);
}

function describe({ budgetMiB, days }: Policy) {
  const expiry = days ? `${days} ${days === 1 ? "day" : "days"} after build` : "immediate";
  return `Cache budget ${size(budgetMiB * MiB)} · expiry ${expiry}`;
}

function showStorage(overview: Awaited<ReturnType<typeof storageOverview>>) {
  const { home, total, available, policy, usage, protectedBytes, reclaimable, incomplete, unreadablePaths, environments, homes } = overview;
  console.log(`${display(home)} · ${size(total)} on disk${incomplete ? " (incomplete)" : ""}${available === undefined ? "" : ` · ${size(available)} available`}`);
  console.log(`${describe(policy)} · ${size(overview.cacheBytes)} in verified images and builds`);
  for (const row of usage) {
    const details = [];
    if (row.reclaimable) details.push(`${size(row.reclaimable)} reclaimable`);
    if (row.protectedBytes) details.push(row.protectedBytes === row.bytes ? "protected" : `${size(row.protectedBytes)} protected`);
    if (row.incomplete) details.push("incomplete");
    const label = row.owner === "protected" ? "" : row.owner;
    console.log([size(row.bytes).padStart(11), display(row.path), label, ...details].filter(Boolean).join(" · "));
  }
  if (environments.length) {
    console.log("Named environments and snapshots");
    for (const row of environments) {
      console.log(`${size(row.bytes).padStart(11)}  ${row.kind.padEnd(11)} ${row.name}${row.incomplete ? " · incomplete" : ""}`);
    }
  }
  if (homes.length) {
    console.log("Other Fabric homes on this machine, not counted above");
    for (const row of homes) {
      console.log(`${size(row.bytes).padStart(11)} · ${display(row.path)} · ${row.running ? "running" : "stopped"} · last used ${new Date(row.used).toISOString().slice(0, 10)}`);
    }
  }
  const retained = Math.max(0, total - reclaimable - protectedBytes);
  console.log(`${size(reclaimable)} reclaimable · ${size(retained)} kept by policy · ${size(protectedBytes)} protected`);
  if (unreadablePaths.length) {
    console.log(`${unreadablePaths.length} unreadable path${unreadablePaths.length === 1 ? "" : "s"} · totals may undercount`);
    for (const path of unreadablePaths) console.log(`  unreadable · ${display(path)}`);
  }
  console.log("Preview this policy with fabric clean --dry-run or all idle images with fabric clean --budget-mib 0 --dry-run.");
  const environmentUsage = usage.find(row => row.name === "environments");
  if (environments.length) {
    if (environments.some(row => row.kind === "environment")) {
      console.log("Stop keeps /workspace; /tmp, /var/tmp and the guest home are temporary.");
      console.log("Stop with fabric env stop NAME; remove a stopped environment with fabric env remove NAME.");
    }
    if (environments.some(row => row.kind === "snapshot")) {
      console.log("Snapshots remain until fabric env remove-snapshot NAME; create one with fabric env snapshot ENV SNAPSHOT.");
    }
    if (environments.some(row => row.kind === "environment" && row.incomplete)) {
      console.log("For an interrupted environment, restore its provider and retry fabric env stop NAME.");
    }
    if (environments.some(row => row.kind === "snapshot" && row.incomplete)) {
      console.log("Review incomplete snapshots with fabric env list; remove one with fabric env remove-snapshot NAME.");
    }
    console.log("Review state with fabric env list.");
  } else if (environmentUsage) {
    console.log("Review environments and snapshots with fabric env list.");
  }
}

type CleanResult = Awaited<ReturnType<typeof manageCache>> & {
  scratch: Awaited<ReturnType<typeof cleanSpanScratch>>;
  stores: StoreAction[];
};

function showClean(result: CleanResult, dryRun: boolean) {
  const { home, policy, entries, actions, reclaimed, protectedBytes, scratch, stores, incomplete, unreadablePaths } = result;
  console.log(`${dryRun ? "Preview" : "Cleanup"} · ${display(home)} · ${size(result.total)} in verified images and builds${incomplete ? " · inventory incomplete" : ""}`);
  console.log(describe(policy));
  for (const item of actions) {
    const reason = item.action === "skipped" ? "changed or in use" : item.reason;
    console.log(`${item.action} · ${size(item.bytes)} · ${display(item.path)} · ${reason} · built ${new Date(item.built).toISOString().slice(0, 10)}`);
  }
  for (const item of entries.filter(protectedImage)) {
    console.log(`protected · ${size(item.bytes)} · ${display(item.path)} · ${item.busy ? "build lock" : "leased or shared"}`);
  }
  for (const item of stores) {
    const reason = item.action === "skipped" ? "changed or in use" : item.reason;
    console.log(`${item.action} · ${size(item.bytes)} · ${display(item.path)} · ${reason} · last used ${new Date(item.used).toISOString().slice(0, 10)}`);
  }
  for (const item of scratch) {
    const reason = item.reason ? display(item.reason) : "owner exited";
    console.log(`span scratch · ${item.action} · ${display(item.path)} · ${reason}`);
  }
  const retained = result.total - protectedBytes - result.reclaimable;
  console.log(`${size(reclaimed)} ${dryRun ? "reclaimable" : "removed"} · ${size(retained)} kept by policy · ${size(protectedBytes)} in protected images`);
  const cleaned = stores.filter(item => item.action !== "skipped");
  if (cleaned.length) console.log(`${size(bytesOf(cleaned))} ${dryRun ? "reclaimable" : "removed"} in other unused files`);
  if (unreadablePaths.length) {
    console.log(`${unreadablePaths.length} unreadable path${unreadablePaths.length === 1 ? "" : "s"} preserved`);
    for (const path of unreadablePaths) console.log(`  unreadable · ${display(path)}`);
  }
  console.log("Provider data, environments, snapshots and unrecognized files stay untouched.");
  if (dryRun && (actions.length || stores.length || scratch.some(item => item.action === "would remove"))) console.log(`Apply with fabric clean --budget-mib ${policy.budgetMiB} --older-than-days ${policy.days}`);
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
  const policy = cachePolicy(values);
  const result = await manageCache(home, policy, !!values["dry-run"]);
  // Automatic cache maintenance never contacts the provider or withdraws exports.
  const scratch = await cleanSpanScratch(result.home, !!values["dry-run"]);
  const unreadable = new Set(result.unreadablePaths);
  const stores = await cleanStores(result.home, !!values["dry-run"], unreadable);
  const output = { ...result, scratch, stores, unreadablePaths: [...unreadable].sort(), incomplete: unreadable.size > 0 };
  if (values.json) console.log(JSON.stringify(output));
  else showClean(output, !!values["dry-run"]);
  return 0;
}
