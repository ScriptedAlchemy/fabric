import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rm } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";
import { decodeJsonText, parseExportName, parseJob, parseSha256, parseWorkspaceChanges } from "@fabric/contract";
import type { Mount, ProviderId, ReadyProviderView, Sha256 } from "@fabric/contract";
import { maxGrantTtlMs, nativeVmMinimumMiB } from "@fabric/contract/membership";
import type { ScheduledJob } from "@fabric/client/provider-pool";
import { attachImage, describe, openFleet } from "./fleet.ts";
import { bundleNames, verifyGroupChanges } from "./group-changes.ts";
import type { Fleet } from "./fleet.ts";
import type { Command } from "./local.ts";
import { publishExport, withdrawExport } from "./share.ts";
import { duration, UsageError } from "./usage.ts";
import { namedReadyProvider } from "./provider-names.ts";

interface GroupOutput {
  readonly path: string;
  readonly sha256?: Sha256;
}

export interface GroupSpec {
  readonly id: string;
  readonly command: Command;
  readonly cpus: number;
  readonly memoryMiB: number;
  readonly provider?: string;
  readonly outputs: readonly GroupOutput[];
  readonly changes?: readonly string[];
}

export interface GroupPlan {
  readonly providers?: readonly string[];
  readonly groups: readonly GroupSpec[];
}

export interface GroupResult extends Omit<ScheduledJob, "index"> {
  readonly id: string;
  readonly outputs?: readonly Required<GroupOutput>[];
  readonly changeCount?: number;
  readonly error?: string;
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const explain = (error: unknown) => error instanceof Error ? error.message : String(error);
const errorCode = (error: unknown) => error instanceof Error && "code" in error ? error.code : undefined;

function fields(value: unknown, allowed: readonly string[], at: string) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new UsageError(`${at} needs an object.`);
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new UsageError(`${at} has an unknown field ${JSON.stringify(key)}.`);
  }
  return value as Record<string, unknown>;
}

function outputDirectories(paths: Iterable<string>) {
  const directories = new Set<string>();
  for (const path of paths) {
    for (let parent = dirname(path); parent !== "."; parent = dirname(parent)) directories.add(parent);
  }
  return directories;
}

export function parseGroupPlan(text: string): GroupPlan {
  const decoded = decodeJsonText(text);
  if (!decoded.ok) throw new UsageError(`Group plan ${decoded.error.path}. ${decoded.error.message}`);
  const { groups, providers } = fields(decoded.value, ["groups", "providers"], "Group plan");
  if (providers !== undefined && (!Array.isArray(providers) || !providers.length ||
      providers.some(name => typeof name !== "string" || !name.trim()) || new Set(providers).size !== providers.length)) {
    throw new UsageError("Group plan providers must be distinct nonempty provider names or IDs.");
  }
  if (!Array.isArray(groups) || !groups.length) throw new UsageError("Group plan needs a nonempty groups array.");
  const ids = new Set<string>();
  return Object.freeze({ ...(providers && { providers: Object.freeze(providers) }), groups: Object.freeze(groups.map((raw: unknown, index): GroupSpec => {
    const at = `Group plan groups[${index}]`;
    const { id, command, cpus, memoryMiB, provider, outputs, changes } = fields(raw, ["id", "command", "cpus", "memoryMiB", "provider", "outputs", "changes"], at);
    const name = parseExportName(id);
    if (!name.ok) throw new UsageError(`${at}.id. ${name.error.message}`);
    const key = name.value.toLowerCase();
    if (ids.has(key)) throw new UsageError(`Duplicate group id ${name.value}.`);
    ids.add(key);
    if (!Array.isArray(command)) throw new UsageError(`${at}.command needs an argv array.`);
    const [file, ...args]: unknown[] = command;
    if (typeof file !== "string" || !args.every(arg => typeof arg === "string")) {
      throw new UsageError(`${at}.command needs a program followed by string arguments.`);
    }
    if (typeof cpus !== "number" || !Number.isSafeInteger(cpus) || cpus < 1) throw new UsageError(`${at}.cpus needs a positive integer.`);
    if (typeof memoryMiB !== "number" || !Number.isSafeInteger(memoryMiB) || memoryMiB < nativeVmMinimumMiB) {
      throw new UsageError(`${at}.memoryMiB needs an integer of at least ${nativeVmMinimumMiB}.`);
    }
    const job = parseJob({ isolation: "guest", where: { kind: "any" }, command: file, args, cpus, memoryMiB });
    if (!job.ok) throw new UsageError(`${at}${job.error.path.slice(1)}. ${job.error.message}`);
    if (provider !== undefined && (typeof provider !== "string" || !provider.trim() || provider.includes("\0"))) {
      throw new UsageError(`${at}.provider needs a provider name or ID.`);
    }
    if (!Array.isArray(outputs)) throw new UsageError(`${at}.outputs needs an array.`);
    const paths = new Set<string>();
    const artifacts = outputs.map((raw: unknown, index): GroupOutput => {
      const location = `${at}.outputs[${index}]`;
      const { path, sha256 } = fields(raw, ["path", "sha256"], location);
      if (typeof path !== "string" || Buffer.byteLength(path) >= 4096 || /[\\\0]/.test(path) || path.normalize("NFC") !== path ||
          path.split("/").some(part => !part || part === "." || part === ".." || Buffer.byteLength(part) > 255)) {
        throw new UsageError(`${location}.path needs a normalized relative file path under /out.`);
      }
      if (paths.has(path)) throw new UsageError(`${location}.path repeats ${JSON.stringify(path)}.`);
      paths.add(path);
      const digest = sha256 === undefined ? undefined : parseSha256(sha256);
      if (digest && !digest.ok) throw new UsageError(`${location}.sha256. ${digest.error.message}`);
      return Object.freeze({ path, ...(digest && { sha256: digest.value }) });
    });
    for (const directory of outputDirectories(paths)) {
      if (paths.has(directory)) throw new UsageError(`${at}.outputs uses ${JSON.stringify(directory)} as both a file and a directory.`);
    }
    const selection = changes === undefined ? undefined : parseWorkspaceChanges(changes);
    if (selection && !selection.ok) throw new UsageError(`${at}.changes. ${selection.error.message}`);
    if (selection && !selection.value.length) throw new UsageError(`${at}.changes needs at least one path.`);
    if (selection && artifacts.some(({ path }) => bundleNames.some(name => name === path.split("/")[0]))) {
      throw new UsageError(`${at}.outputs conflicts with the reserved workspace change files.`);
    }
    const argv: Command = [file, ...args];
    return Object.freeze({ id: name.value, command: Object.freeze(argv), cpus, memoryMiB,
      ...(provider !== undefined && { provider }), outputs: Object.freeze(artifacts), ...(selection && { changes: selection.value }) });
  })) });
}

async function resolveProviders(fleet: Fleet, plan: GroupPlan, signal: AbortSignal) {
  await fleet.pool.registry.refresh();
  signal.throwIfAborted();
  const ready = fleet.pool.registry.list().filter((view): view is ReadyProviderView => view.state === "ready");
  const native = ready.filter(view => view.capabilities.backends.some(backend => backend.kind === "native-vm"));
  const resolveProvider = (provider: string) => {
    const id = namedReadyProvider(fleet.pool.registry.list(), provider).capabilities.id;
    const match = ready.find(view => view.capabilities.id === id)!;
    if (!native.includes(match)) throw new UsageError(`Provider ${provider} does not offer native VM guests.`);
    return match;
  };
  const allowed = plan.providers?.map(resolveProvider) ?? native;
  if (new Set(allowed).size !== allowed.length) throw new UsageError("Group plan providers resolve to the same provider.");
  const named = plan.groups.map(({ provider }) => {
    if (provider === undefined) return;
    const match = resolveProvider(provider);
    if (!allowed.includes(match)) throw new UsageError(`Provider ${provider} is outside the group plan providers.`);
    return match;
  });
  const pinned = named.filter(view => view !== undefined);
  const eligible = plan.providers || !pinned.length ? allowed : pinned;
  if (new Set(eligible.map(view => view.capabilities.architecture)).size > 1) {
    throw new UsageError("A groups run uses one image platform. Pin groups to providers with the same native guest architecture.");
  }
  return { named, eligible, native: allowed };
}

async function verifyOutputs(directory: string, outputs: readonly GroupOutput[], signal: AbortSignal) {
  const files = new Map(outputs.map(output => [output.path, output.sha256]));
  const directories = outputDirectories(files.keys());
  const verified = new Map<string, Required<GroupOutput>>();
  async function visit(parent: string) {
    signal.throwIfAborted();
    for (const entry of await readdir(join(directory, parent), { withFileTypes: true, encoding: "buffer" })) {
      const relative = join(parent, utf8.decode(entry.name));
      if (entry.isDirectory() && directories.has(relative)) {
        await visit(relative);
        continue;
      }
      if (!entry.isFile() || !files.has(relative)) throw new Error(`Unexpected output entry ${JSON.stringify(relative)}. Expected declared regular files.`);
      const file = await open(join(directory, relative), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if (!(await file.stat()).isFile()) throw new Error(`Output ${JSON.stringify(relative)} is not a regular file.`);
        const hash = createHash("sha256");
        for await (const chunk of file.createReadStream({ autoClose: false, signal })) hash.update(chunk);
        const digest = parseSha256(hash.digest("hex"));
        if (!digest.ok) throw new Error(digest.error.message);
        const expected = files.get(relative);
        if (expected !== undefined && digest.value !== expected) {
          throw new Error(`SHA-256 mismatch for ${JSON.stringify(relative)}. Expected ${expected}, got ${digest.value}.`);
        }
        verified.set(relative, { path: relative, sha256: digest.value });
      } finally {
        await file.close();
      }
    }
  }
  await visit("");
  return outputs.map(({ path }) => {
    const result = verified.get(path);
    if (!result) throw new Error(`Missing output ${JSON.stringify(path)}.`);
    return result;
  });
}

async function requireUnused(path: string) {
  try { await lstat(path); }
  catch (error) {
    if (errorCode(error) === "ENOENT") return;
    throw error;
  }
  throw new UsageError(`Output path already exists: ${path}`);
}

const runFile = promisify(execFile);

async function publishDirectory(stage: string, out: string) {
  // fs.rename can replace an empty directory. Use the system's exclusive rename instead.
  if (process.platform === "darwin") {
    const script = `ObjC.bindFunction("renamex_np", ["int", ["char *", "char *", "unsigned int"]]);
function run([source, target]) { return $.renamex_np(source, target, 4); }`;
    const result = await runFile("/usr/bin/osascript", ["-l", "JavaScript", "-e", script, stage, out]);
    if (result.stdout.trim() === "0") return;
  } else {
    // GNU mv uses an exclusive rename with -n. --no-copy prevents a non-atomic copy on failure.
    try {
      await runFile("mv", ["--no-copy", "--no-clobber", "--no-target-directory", "--", stage, out]);
    } catch (error) {
      await requireUnused(out);
      if (process.platform !== "linux") throw error;
      // Older coreutils lacks --no-copy. RENAME_NOREPLACE also protects a destination created during this call.
      const python = `import ctypes, os, sys
libc = ctypes.CDLL(None, use_errno=True)
if libc.renameat2(-100, os.fsencode(sys.argv[1]), -100, os.fsencode(sys.argv[2]), 1) != 0:
    code = ctypes.get_errno()
    raise OSError(code, os.strerror(code))`;
      await runFile("/usr/bin/python3", ["-I", "-c", python, stage, out])
        .catch(async failure => { await requireUnused(out); throw failure; });
    }
    if (await lstat(stage).then(() => false, error => errorCode(error) === "ENOENT")) return;
  }
  await requireUnused(out);
  throw new Error(`Could not publish groups output at ${out}.`);
}

async function removeStage(stage: string) {
  try {
    await rm(stage, { recursive: true, force: true });
  } catch (error) {
    if (errorCode(error) !== "EACCES" && errorCode(error) !== "EPERM") throw error;
    async function restoreOwnerAccess(path: string) {
      await chmod(path, 0o700);
      for (const entry of await readdir(path, { withFileTypes: true })) {
        if (entry.isDirectory()) await restoreOwnerAccess(join(path, entry.name));
      }
    }
    await restoreOwnerAccess(stage);
    await rm(stage, { recursive: true, force: true });
  }
}

function inside(directory: string, path: string) {
  const suffix = relative(directory, path);
  return suffix !== ".." && !suffix.startsWith("../");
}

interface GroupVerifier {
  ready(id: string, directory: string, outputs: readonly Required<GroupOutput>[]): Promise<void>;
  drain(): Promise<void>;
}

function ipcVerifier(signal: AbortSignal): GroupVerifier {
  if (!process.send) throw new UsageError("--verify-ipc needs a parent IPC channel.");
  return {
    async ready(id, directory, outputs) {
      await new Promise<void>((resolve, reject) => {
        process.send!({ type: "group-ready", id, directory, outputs }, (error: Error | null) => error ? reject(error) : resolve());
      });
    },
    async drain() {
      signal.throwIfAborted();
      if (!process.connected) throw new Error("Group verifier disconnected.");
      const reply = Promise.withResolvers<void>();
      const disconnected = () => reply.reject(new Error("Group verifier disconnected."));
      const abort = () => reply.reject(signal.reason);
      const receive = (message: unknown) => message === "verified" ? reply.resolve() : reply.reject(new Error("Group verifier failed."));
      process.once("disconnect", disconnected);
      process.once("message", receive);
      signal.addEventListener("abort", abort, { once: true });
      try {
        process.send!({ type: "groups-ready" }, (error: Error | null) => { if (error) reply.reject(error); });
        await reply.promise;
      } finally {
        process.off("message", receive);
        process.off("disconnect", disconnected);
        signal.removeEventListener("abort", abort);
      }
    },
  };
}

type GroupRunOptions = { readonly verifier?: GroupVerifier; readonly incremental?: boolean; readonly workspace?: string; readonly signal: AbortSignal; readonly image: string; readonly out: string; readonly deadlineMs: number };

async function runGroups(plan: GroupPlan, { signal, image, out, deadlineMs, workspace, incremental, verifier }: GroupRunOptions) {
  const started = performance.now();
  await requireUnused(out);
  const parent = await realpath(dirname(out));
  const destination = join(parent, basename(out));
  if (workspace && inside(workspace, destination)) throw new UsageError("Choose --out outside the source workspace.");
  signal.throwIfAborted();
  const deadlineAt = started + deadlineMs;
  await using fleet = await openFleet({ roots: true, signal, rootDeadline: deadlineAt });
  if (workspace && inside(workspace, await realpath(fleet.home))) throw new UsageError("Keep FABRIC_HOME outside the source workspace.");
  const { named, eligible, native } = await resolveProviders(fleet, plan, signal);
  const attached = await attachImage(fleet, { size: {}, command: plan.groups[0]!.command }, image, undefined, signal, eligible, workspace, incremental);
  const audience = native.filter(view => view.capabilities.architecture === fleet.architecture).map(view => view.capabilities.id);
  const reports: GroupResult[] = [];
  let published = false;
  let failure: string | undefined;
  const report = (error?: string) => ({ groups: reports, image: attached.image, out, published, deadlineMs,
    ...(incremental && { workspaceEditCount: attached.snapshot?.edits?.length ?? 0 }),
    ...(attached.snapshot && { workspaceSha256: attached.snapshot.digest }),
    elapsedMs: performance.now() - started, ...(error !== undefined && { error }) });
  const guestWritable = 0o777, ownerOnly = 0o700;
  const stage = await mkdtemp(join(parent, ".fabric-groups-"));
  const exports = new Map<number, { name: Mount["export"]; publicationId: string; response: { destroy(): void } }>();
  const checks = new Map<number, Promise<GroupResult>>();
  async function withdraw(index: number) {
    const entry = exports.get(index)!;
    exports.delete(index);
    try { if (!await withdrawExport(fleet.home, entry.name, entry.publicationId)) throw new Error("Export withdrawal was not confirmed."); }
    finally { entry.response.destroy(); }
  }
  async function verify(scheduled: ScheduledJob): Promise<GroupResult> {
    const { index, ...job } = scheduled;
    const group = plan.groups[index]!;
    const { outcome } = job;
    const cleanup = await withdraw(index).then(() => undefined, error => `Could not withdraw /out. ${explain(error)}`);
    if (outcome.status !== "done" || outcome.exitCode !== 0 || cleanup !== undefined) {
      return { id: group.id, ...job, error: [outcome.status === "done" && outcome.exitCode === 0 ? undefined :
        describe(scheduled), cleanup].filter(Boolean).join(". ") };
    }
    try {
      signal.throwIfAborted();
      const directory = join(stage, group.id);
      await chmod(directory, ownerOnly);
      const expected = group.changes ? [...group.outputs, ...bundleNames.map(path => ({ path }))] : group.outputs;
      const outputs = await verifyOutputs(directory, expected, signal);
      let changes;
      if (group.changes) {
        if (!attached.snapshot) throw new Error("Missing workspace baseline.");
        changes = await verifyGroupChanges(directory, group.changes, attached.snapshot.baseline, signal);
      }
      await verifier?.ready(group.id, directory, outputs);
      return { id: group.id, ...job, outputs, ...(changes && { changeCount: changes.length }) };
    } catch (error) {
      return { id: group.id, ...job, error: explain(error) };
    }
  }
  function onSettled(job: ScheduledJob) {
    if (!checks.has(job.index)) checks.set(job.index, verify(job));
  }
  try {
    const requests = [];
    for (const [index, group] of plan.groups.entries()) {
      signal.throwIfAborted();
      const name = parseExportName(`groups-${randomUUID()}`);
      if (!name.ok) throw new Error(name.error.message);
      const provider: ProviderId | undefined = named[index]?.capabilities.id;
      const directory = join(stage, group.id);
      await mkdir(directory);
      await chmod(directory, guestWritable);
      const publicationId = randomUUID();
      const { response } = await publishExport(fleet.home, { name: name.value, directory, mode: "rw",
        allow: provider ? [provider] : audience, ttlMs: maxGrantTtlMs }, publicationId, signal);
      exports.set(index, { name: name.value, publicationId, response });
      requests.push({ ...attached.request, command: group.command, size: { cpus: group.cpus, memoryMiB: group.memoryMiB },
        ...(attached.snapshot?.edits && { workspaceEdits: attached.snapshot.edits }),
        ...(workspace && { cwd: "/workspace", workspaceChanges: group.changes ?? [] }),
        ...(provider && { provider }), mounts: [{ export: name.value, at: "/out", mode: "rw" }] as const });
    }
    const jobs = await fleet.scheduleMany(requests, { signal, deadlineAt, backend: "native-vm", providers: new Set(audience), onSettled });
    for (const job of jobs) onSettled(job);
    for (const [index, group] of plan.groups.entries()) {
      const check = checks.get(index);
      if (!check) throw new Error(`The scheduler returned no outcome for group ${group.id}.`);
      reports.push(await check);
    }
    signal.throwIfAborted();
    if (reports.every(group => group.error === undefined)) {
      await verifier?.drain();
      signal.throwIfAborted();
      await publishDirectory(stage, destination);
      published = true;
    }
  } catch (error) {
    signal.throwIfAborted();
    failure = explain(error);
  } finally {
    await Promise.allSettled([...checks.values(), ...Array.from(exports.keys(), withdraw)]);
    if (!published) await removeStage(stage).catch(error => {
      failure = [failure, `Could not remove groups staging directory ${stage}. ${explain(error)}`].filter(Boolean).join(". ");
    });
  }
  return report(failure);
}

export async function groupsCommand(args: string[], signal: AbortSignal) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    "verify-ipc": { type: "boolean" }, incremental: { type: "boolean", default: false }, workspace: { type: "string" }, image: { type: "string" }, out: { type: "string" }, deadline: { type: "string", default: "60s" }, json: { type: "boolean" },
  } });
  if ((values.incremental && !values.workspace) || positionals.length !== 1 || !positionals[0] || !values.image || !values.out || values.workspace === "" || /[\s\0]/.test(values.image) || values.out.includes("\0")) {
    throw new UsageError("Use fabric groups PLAN.json --image REF --out NEW_DIR [--workspace DIR [--incremental]] [--deadline DURATION] [--json].");
  }
  const deadlineMs = duration("deadline", values.deadline);
  const out = resolve(values.out);
  let text: string;
  const bytes = await readFile(positionals[0], { signal });
  try { text = utf8.decode(bytes); }
  catch { throw new UsageError("Group plan must be UTF-8."); }
  const plan = parseGroupPlan(text);
  if (!values.workspace && plan.groups.some(group => group.changes)) throw new UsageError("Group changes require --workspace DIR.");
  const workspace = values.workspace && await realpath(values.workspace);
  const result = await runGroups(plan, { signal, image: values.image, out, deadlineMs, incremental: values.incremental,
    ...(values["verify-ipc"] && { verifier: ipcVerifier(signal) }), ...(workspace && { workspace }) });
  if (values.json) process.stdout.write(JSON.stringify(result) + "\n");
  else {
    for (const group of result.groups) {
      process.stdout.write(`${group.id}${group.provider ? ` on ${group.provider.name}` : ""}: ${group.error ?? "verified"}\n`);
      for (const output of group.outputs ?? []) process.stdout.write(`  ${output.sha256}  ${group.id}/${output.path}\n`);
    }
    if (result.error) process.stderr.write(`fabric: ${result.error}\n`);
    if (result.published) process.stdout.write(`Published ${result.out}\n`);
  }
  return result.published ? 0 : 1;
}
