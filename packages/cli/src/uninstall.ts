import { execFile } from "node:child_process";
import { lstat, readdir, readlink, realpath, rm, rmdir, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs, promisify } from "node:util";
import { field } from "@fabric/contract/wire";
import { cacheDirectory } from "@fabric/guest/native";
import { fabricHome, machineDirectory, readProviderIdentity, recordedHomes } from "@fabric/provider/provider-identity";
import { savedState } from "@fabric/provider/saved-state";
import { mainModule } from "./build-dir.ts";
import { whileStopped } from "./control-socket.ts";
import { diskUsage } from "./disk-usage.ts";
import { removeTree } from "./environment-store.ts";
import { managedInstall } from "./managed-install.ts";
import type { ManagedInstall } from "./managed-install.ts";
import { existingService, serviceLayout, uninstallService } from "./service.ts";
import type { CommandRunner, ServiceLayout } from "./service.ts";
import { setup } from "./staging-store.ts";
import { display, size } from "./storage.ts";
import { UsageError } from "./usage.ts";

const identity = "identity.pem";
/** Everything Fabric writes at the top of a home. Uninstall leaves any other name, so a new one belongs here. */
const homeNames = new Set([...Object.values(savedState).map(({ file }) => file), identity,
  "actors.sqlite", "artifacts", "builds", "coherent.json", "compilers", "control-recovery.sqlite", "control.sock", "environments",
  "export-snapshots", "fleet-admission.sqlite", "fleet-roots", "fleets.json", "gpu-memory-peak.json", "group-archives",
  "image-archives", "image-documents", "jobs.sqlite", "port", "quiet-until", "release-cache", "releases", "root-digests", "roots", "service",
  "span-scratch", "staging", "update.log", "work-disks"]);
const homeForms = /^(?:[a-z-]+\.sqlite-(?:journal|shm|wal)|old-\d+\.sock|\.fabric-[0-9a-f-]{36}\.tmp)$/;
export const isHomeEntry = (name: string) => homeNames.has(name) || homeForms.test(name) || setup.test(name);

const machineNames = /^(?:caches|checkouts|git|images)$/;
/** The native helpers' cache: verified helpers by digest, images and disks of local guests, and the machine directory. */
const cacheNames = /^(?:images|work-disks|[0-9a-f]{64})$/;
/** Images with their locks and pins, and layers, where earlier builds shared them. Nothing uses that directory now. */
const earlierImageNames = /^(?:layers|[0-9a-f]{64}(?:\.[\w.-]+)?)$/;
export function earlierImages() {
  const caches = process.env.XDG_CACHE_HOME || join(homedir(), process.platform === "darwin" ? "Library/Caches" : ".cache");
  return join(caches, "fabric", "images");
}

export interface RunningProcess { readonly pid: number; readonly parent: number; readonly command: string }

export interface UninstallDeps {
  layout?: ServiceLayout;
  run?: CommandRunner;
  /** Every process of this user. */
  processes?: () => Promise<readonly RunningProcess[]>;
  install?: ManagedInstall | undefined;
}

interface Target {
  readonly what: string;
  readonly path: string;
  readonly bytes: number;
  readonly notes: readonly string[];
  /** Removes it and answers what had to stay. */
  remove(): Promise<readonly string[]>;
}

async function userProcesses() {
  const { stdout } = await promisify(execFile)("ps", ["-Aww", "-o", "uid=,pid=,ppid=,args="], { maxBuffer: 64 * 1024 ** 2 });
  return stdout.split("\n").flatMap(line => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    return match && Number(match[1]) === process.getuid?.() ? [{ pid: Number(match[2]), parent: Number(match[3]), command: match[4]! }] : [];
  });
}

/** The Fabric commands that run now, apart from this one and what started it. */
function fabricProcesses(all: readonly RunningProcess[]) {
  const byPid = new Map(all.map(entry => [entry.pid, entry]));
  const mine = new Set<number>();
  // In a container this can be process 1.
  for (let pid = process.pid; pid > 0 && !mine.has(pid); pid = byPid.get(pid)?.parent ?? 0) mine.add(pid);
  return all.filter(({ pid, command }) => !mine.has(pid) && /cli\/dist\/cli\/main\.mjs(?=\s|$)|\/\.?bin\/fabric(?=\s|$)/.test(command));
}

/** Those of them that the installed service started, itself included. */
function ofService(running: readonly RunningProcess[], recordPath: string) {
  const own = new Set(running.filter(({ command }) => command.includes(`service run --record ${recordPath}`)).map(({ pid }) => pid));
  for (let before = -1; before !== own.size;) {
    before = own.size;
    for (const { pid, parent } of running) if (own.has(parent)) own.add(pid);
  }
  return own;
}

async function present(path: string) {
  return lstat(path).catch(error => {
    if (field(error, "code") === "ENOENT" || field(error, "code") === "ENOTDIR") return undefined;
    throw error;
  });
}

async function ownDirectory(path: string) {
  const info = await present(path);
  return !!info?.isDirectory() && info.uid === process.getuid?.() && !(info.mode & 0o022);
}

async function removeIfEmpty(path: string) {
  try { await rmdir(path); }
  catch (error) {
    if (!["ENOENT", "ENOTDIR", "ENOTEMPTY", "EEXIST"].includes(String(field(error, "code")))) throw error;
  }
}

/** Removes the entries of `directory` that `ours` names, then the directory if that empties it. */
async function removeNamed(directory: string, ours: (name: string) => boolean, last?: string) {
  const kept: string[] = [];
  const names = (await readdir(directory)).sort((a, b) => Number(a === last) - Number(b === last));
  for (const name of names) {
    const path = join(directory, name);
    const info = await present(path);
    if (!info) continue;
    if (!ours(name) || info.uid !== process.getuid?.()) kept.push(path);
    else if (info.isSymbolicLink()) {
      // The link is Fabric's. What it leads to can hold anything.
      kept.push(resolve(directory, await readlink(path)));
      await unlink(path);
    } else await removeTree(path);
  }
  await removeIfEmpty(directory);
  return kept;
}

async function homeTarget(home: string, seen: Set<string>, unreadable: Set<string>): Promise<Target> {
  const names = await readdir(home);
  const notes = [];
  if (names.includes(savedState.authority.file)) notes.push("It owns a fabric. The other machines of that fabric lose their seed.");
  if (names.includes(savedState.enrollment.file)) {
    notes.push(`It is a member of a fabric. To remove it there too, run on the seed: fabric revoke ${(await readProviderIdentity(home)).id}`);
  }
  const work = names.includes("environments")
    ? (await readdir(join(home, "environments"))).filter(name => /^(?:environment|snapshot)-/.test(name)) : [];
  if (work.length) notes.push(`WORK IS LOST: it holds ${work.length} environments and snapshots with their files: ${work.map(display).join(", ")}`);
  if (names.includes("artifacts") && (await readdir(join(home, "artifacts"))).length) notes.push("WORK IS LOST: it holds outputs that checks published in artifacts.");
  let bytes = 0;
  for (const name of names) if (isHomeEntry(name)) bytes += await diskUsage(join(home, name), seen, unreadable);
  return {
    what: "home", path: home, bytes, notes,
    async remove() {
      const kept = await whileStopped(home, () => removeNamed(home, isHomeEntry, identity));
      if (!kept) throw new Error(`A provider started in ${home}. Stop it and run fabric uninstall again.`);
      return kept;
    },
  };
}

/** What Fabric has on this machine for this user, in the order it goes. */
export async function planUninstall({ layout = serviceLayout(), run, processes = userProcesses, ...deps }: UninstallDeps = {}) {
  const service = await existingService(layout, run);
  const install = "install" in deps ? deps.install : await managedInstall(mainModule) ?? (service && await managedInstall(service.cli).catch(() => undefined));
  const running = fabricProcesses(await processes());
  const own = service ? ofService(running, layout.recordPath) : new Set<number>();
  const targets: Target[] = [], unproven: { path: string; why: string }[] = [];
  const seen = new Set<string>(), unreadable = new Set<string>();

  if (service) {
    const definition = layout.platform === "linux" ? layout.unitPath : layout.plistPath;
    targets.push({ what: "service", path: definition, bytes: 0, notes: own.size ? ["It is running. Its jobs are stopped."] : [], async remove() {
      await uninstallService({ paths: layout, ...(run && { run }) });
      const deadline = Date.now() + 60_000;
      while (fabricProcesses(await processes()).some(({ pid }) => own.has(pid))) {
        if (Date.now() > deadline) throw new Error("The Fabric service was removed, but its processes have not ended. Run fabric uninstall again once they have.");
        await delay(200);
      }
      return [];
    } });
  }

  const records = await recordedHomes();
  const named = [...records.map(({ path }) => path), fabricHome(), ...(service ? [service.home] : [])];
  const homes = new Set<string>();
  for (const path of named) {
    const home = await realpath(path).catch(() => undefined);
    if (home) homes.add(home);
  }
  // A home inside another, such as one a killed benchmark left in staging, goes with it.
  const outer = [...homes].filter(home => ![...homes].some(other => home.startsWith(other + sep))).sort();
  for (const home of outer) {
    if (await ownDirectory(home) && await readProviderIdentity(home).then(() => true, () => false)) {
      targets.push(await homeTarget(home, seen, unreadable));
    } else unproven.push({ path: home, why: "no private directory with a readable Fabric identity, which shows that it is a home" });
  }

  const cache = cacheDirectory(), machine = machineDirectory(), earlier = earlierImages();
  for (const [what, path, ours] of [["shared caches", machine, machineNames], ["helper cache", cache, cacheNames],
    ["images of earlier builds", earlier, earlierImageNames]] as const) {
    if (!await present(path)) continue;
    if (!await ownDirectory(path)) {
      unproven.push({ path, why: "others can write to it, so it can hold files that are not Fabric's" });
      continue;
    }
    const all = await readdir(path), names = all.filter(name => ours.test(name));
    let bytes = 0;
    for (const name of names) bytes += await diskUsage(join(path, name), seen, unreadable);
    if (names.length || !all.length) targets.push({ what, path, bytes, notes: [], async remove() {
      const kept = await removeNamed(path, name => ours.test(name));
      for (const parent of [cache, dirname(earlier)]) await removeIfEmpty(parent);
      return kept;
    } });
  }

  const log = await present(layout.logPath);
  if (log?.isFile()) {
    targets.push({ what: "service log", path: layout.logPath, bytes: log.blocks * 512, notes: [], async remove() {
      await rm(layout.logPath, { force: true });
      await removeIfEmpty(dirname(layout.logPath));
      return [];
    } });
  }
  if (install) {
    // It runs this command, so it goes last. An interrupted update leaves its download beside it.
    const update = join(install.prefix, "lib", ".fabric-update");
    targets.push({ what: "installation", path: install.installDir, notes: [],
      bytes: await diskUsage(install.installDir, seen, unreadable) + await diskUsage(update, seen, unreadable),
      async remove() {
        await removeTree(update);
        await rm(install.launcher, { force: true });
        await removeTree(install.installDir);
        return [];
      } });
  }
  return { targets, unproven, blockers: running.filter(({ pid }) => !own.has(pid)), layout, records, unreadable };
}

/** Removes a plan's targets in order. Stops at the first that fails, so that a second run can continue. */
export async function applyUninstall({ targets, layout, records }: Awaited<ReturnType<typeof planUninstall>>, log: (line: string) => void) {
  const kept: string[] = [];
  for (const { what, path, remove } of targets) {
    kept.push(...await remove());
    log(`removed · ${what} · ${display(path)}`);
  }
  for (const { path, record } of records) if (!await present(join(path, identity))) await rm(record, { force: true });
  if (records[0]) {
    const directory = dirname(records[0].record);
    await removeIfEmpty(directory);
    await removeIfEmpty(dirname(directory));
  }
  // The lock that setup takes. It lies beside the service record.
  await rm(join(dirname(layout.recordPath), "setup.sqlite"), { force: true });
  await removeIfEmpty(dirname(layout.recordPath));
  return kept;
}

async function confirmed() {
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try { return (await prompt.question('Type "uninstall" to remove all of this: ')).trim() === "uninstall"; }
  finally { prompt.close(); }
}

export async function uninstallCommand(args: string[], deps: UninstallDeps = {}) {
  const { values } = parseArgs({ args, options: { "dry-run": { type: "boolean" }, yes: { type: "boolean" } } });
  const plan = await planUninstall(deps);
  const { targets, unproven, blockers, unreadable } = plan;
  if (!targets.length) console.log("Fabric has nothing on this machine for this user.");
  else console.log("Fabric on this machine, for this user");
  for (const { what, path, bytes, notes } of targets) {
    console.log(`${size(bytes).padStart(11)} · ${what} · ${display(path)}`);
    for (const note of notes) console.log(`${" ".repeat(14)}${note}`);
  }
  for (const { path, why } of unproven) console.log(`stays · ${display(path)} · ${why}`);
  for (const path of unreadable) console.log(`unreadable · ${display(path)} · its size is not counted`);
  if (blockers.length) {
    console.log("These Fabric processes run outside the installed service and use some of this. Stop them first, with their own service manager if they have one.");
    for (const { pid, command } of blockers) console.log(`  ${pid} · ${display(command.slice(0, 200))}`);
  }
  if (values["dry-run"]) return 0;
  if (blockers.length) throw new Error("Nothing was removed.");
  if (!targets.length) return 0;
  if (!values.yes) {
    if (!process.stdin.isTTY) throw new UsageError("Nothing was removed. Pass --yes to uninstall without a terminal.");
    if (!await confirmed()) {
      console.log("Nothing was removed.");
      return 1;
    }
  }
  const kept = await applyUninstall(plan, console.log);
  for (const path of kept) console.log(`stays · ${display(path)} · not made by Fabric, or reached through a link`);
  return 0;
}
