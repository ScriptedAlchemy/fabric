import { spawn } from "node:child_process";
import { mkdir, readFile, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Writable } from "node:stream";
import { decodeJsonText, jobInputsAt, parseReceipt } from "@fabric/contract";
import type { GuestArchitecture, GuestNetwork, GuestReceipt, ProviderId, ReadyProviderView, Sha256 } from "@fabric/contract";
import { errorMessage, field } from "@fabric/contract/wire";
import { privateRead, privateWrite } from "@fabric/provider/provider-identity";
import { active, EnvironmentOutcomeUnknown, EnvironmentRefused, EnvironmentUnavailable, requestEnvironment } from "./environment-session.ts";
import { mainModule, version } from "./build-dir.ts";
import { entries, entryPath, present, removeTree, workspaceDirectory } from "./environment-store.ts";
import type { EnvironmentRecord } from "./environment-store.ts";
import type { JobContext } from "./jobs.ts";
import type { StagedInputs } from "./job-inputs.ts";
import type { GuestIo } from "./local.ts";
import { jobCommandLine, launchScript, startedFile } from "./live-launcher.ts";
import type { LiveBind } from "./live-launcher.ts";
import { contains } from "./project.ts";
import { stageSetup } from "./project-setup.ts";
import type { ProjectSetup } from "./project-setup.ts";
import { copiedCommand, copyArchiveAt, copyOutputsAt, gitTrust } from "./project-copy.ts";
import type { ProjectCopy } from "./project-copy.ts";
import type { ProjectGitDirectory } from "./project-git.ts";
import { matchesRequirements, type Requirements } from "./requirements.ts";
import { readLocalRoot } from "./root-architecture.ts";
import { recordReceipt, type RequestedGuest } from "./run.ts";
import type { OpenSpan } from "./span-open.ts";
import { guestAdmissionMs } from "./usage.ts";

export const sharePath = (index: number) => `/fabric-shares/${index}` as const;

interface LiveMember {
  id: ProviderId;
  name: string;
  platform: string;
  architecture: GuestArchitecture;
  backend: GuestReceipt["backend"];
  bootId: string;
  placement: GuestReceipt["placement"];
}

/** What a running session tells `fabric run` about its guests. The first member is the origin. */
interface LiveRecord { id: string; version: string; root: Sha256; members: LiveMember[] }

const recordFile = (path: string) => join(path, "live.json");
const attemptFile = (path: string) => join(path, "last-start");
/** Left by `fabric env stop`, so that a run does not start again what its owner stopped. */
const stoppedFile = (path: string) => join(path, "stopped");

// The dispatcher in scripts/fleet-ci/coordinator keeps CI's live Span by the same limits.
const minute = 60_000;
export const liveLimits = {
  /** A Span takes no job that its providers, which end every guest after eight hours, might end. */
  stopAfterMs: 7 * 60 * minute,
  /** A retired Span ends with its last job, or after this. */
  finishWithinMs: 60 * minute,
  /** How often a Span that opened without a machine looks for it. It ends when the machine is back, and the next one has it. */
  rejoinAfterMs: 10 * minute,
  /** The wait after a failed start, doubled each time. */
  reopenAfterMs: 20_000, reopenAtMostMs: 10 * minute,
};
/** What a guest of its own gets when a run names no size. */
const defaultSize = { cpus: 1, memoryMiB: 2048 };

async function rootDigest(home: string, archive: string, signal: AbortSignal) {
  return (await readLocalRoot(archive, performance.now() + guestAdmissionMs(true), signal, join(home, "root-digests"))).sha256;
}

/** Measure each member once, and publish the Span to `fabric run`. Returns what withdraws it. */
export async function publishLiveSpan(home: string, path: string, record: EnvironmentRecord, views: readonly ReadyProviderView[],
  span: Pick<OpenSpan, "run">, signal: AbortSignal) {
  const root = await rootDigest(home, record.root!, signal);
  const alone = views.length === 1;
  const members: LiveMember[] = [];
  for (const view of views) {
    const { id, name, platform, architecture, backends } = view.capabilities;
    const backend = backends.find(offer => offer.kind === "native-vm");
    if (!backend) throw new Error(`Provider ${name} runs no native guest.`);
    const onMember = (script: string) => span.run("/bin/sh", ["-c", script], { signal, cwd: "/", ...(!alone && { env: { FABRIC_SPAN_TARGET: name } }) });
    const result = await onMember(`/bin/sh -c 'cat /proc/sys/kernel/random/boot_id /sys/devices/system/cpu/online; nproc; sed -n "s/^MemTotal: *\\([0-9]*\\) kB/\\1/p" /proc/meminfo'`);
    const [bootId, cpuList, cpus, kib] = result.stdout.trim().split("\n");
    if (result.exitCode !== 0 || !bootId || !cpuList || !kib) throw new Error(`Could not read the live Span's guest on ${name}. ${result.error ?? result.stderr}`);
    // The origin runs no jobs unless it is alone. An older guest image cannot give a job a network, so find out now.
    if (alone || view !== views[0]) {
      const job = await onMember("/usr/local/bin/fabric-job --user root --memory-mib 64 -- /bin/true");
      if (job.exitCode !== 0) throw new Error(`The live Span's guest on ${name} cannot run jobs. ${job.error ?? job.stderr.trim()}`);
    }
    members.push({ id, name, platform, architecture, backend, bootId,
      placement: { onlineCpus: Number(cpus), cpuList, memoryMiB: Math.floor(Number(kib) / 1024) } });
  }
  if (new Set(members.map(member => member.bootId)).size !== members.length) throw new Error("Two members of the live Span answered from one guest.");
  await privateWrite(recordFile(path), JSON.stringify({ id: record.id, version, root, members } satisfies LiveRecord));
  await removeTree(attemptFile(path));
  return () => retireLiveSpan(path);
}

/** Take no more jobs. Those already running are not affected. */
export const retireLiveSpan = (path: string) => removeTree(recordFile(path));

export async function holdStopped(path: string, stopped: boolean) {
  if (stopped) await privateWrite(stoppedFile(path), "");
  else await removeTree(stoppedFile(path));
}

/** When a Span that is down may be started again, from its last attempts. */
export function nextStart(attempt: { at: number; failures: number } | undefined) {
  if (!attempt) return 0;
  return attempt.at + Math.min(liveLimits.reopenAtMostMs, liveLimits.reopenAfterMs * 2 ** Math.min(attempt.failures, 10));
}

/** Start a Span that is down, in the background, for the runs after this one. */
async function startInBackground(path: string, name: string) {
  if (await present(stoppedFile(path))) return;
  const bytes = await privateRead(attemptFile(path)).catch(() => undefined);
  const decoded = bytes && decodeJsonText(bytes.toString());
  const attempt = decoded?.ok ? decoded.value as { at: number; failures: number } : undefined;
  if (Date.now() < nextStart(attempt)) return;
  // A start that succeeds removes the record.
  await privateWrite(attemptFile(path), JSON.stringify({ at: Date.now(), failures: (attempt?.failures ?? -1) + 1 }));
  spawn(process.execPath, [mainModule, "env", "start", name], { detached: true, stdio: "ignore" }).on("error", () => {}).unref();
}

export interface LiveSpan {
  readonly path: string;
  readonly record: EnvironmentRecord;
  /** The export every member mounts at /workspace, with one folder for each job. */
  readonly directory: string;
  readonly root: Sha256;
  readonly origin: LiveMember;
  /** The members that can take this job. */
  readonly members: readonly LiveMember[];
}

interface LiveRequest {
  root: string;
  network: GuestNetwork | undefined;
  size: { cpus?: number; memoryMiB?: number };
  target: string | undefined;
  needs: Requirements | undefined;
  architecture: GuestArchitecture | undefined;
  /** Host directories the job mounts beside its copy. */
  directories: readonly string[];
}

/** The member a job may run on, or none when the job needs a guest of its own. */
export function suitableMembers(members: readonly LiveMember[], record: Pick<EnvironmentRecord, "network" | "shares">, job: Omit<LiveRequest, "root">) {
  if (job.network === "direct" && record.network !== "direct") return [];
  // The launcher separates the two sides of a mount with a colon.
  if (!job.directories.every(directory => !directory.includes(":") && record.shares?.some(share => contains(share, directory)))) return [];
  // The origin runs no jobs unless it is alone.
  const workers = members.length > 1 ? members.slice(1) : members;
  const fits = workers.filter(member => (job.size.cpus ?? 1) <= member.placement.onlineCpus &&
    // A guest sees less than the RAM it was given, because its kernel keeps some.
    (job.size.memoryMiB ?? 0) <= member.placement.memoryMiB &&
    (!job.architecture || job.architecture === member.architecture) &&
    (!job.needs || matchesRequirements(job.needs, { ...member, backends: [member.backend] })));
  if (job.target) return fits.filter(member => job.target === member.name || job.target === member.id);
  // Span chooses among all of them, so one that does not fit leaves the job to the fleet.
  return fits.length === workers.length ? fits : [];
}

/**
 * A running live Span that can take this job, or undefined when the fleet should boot a guest for it. One that is down
 * and would hold the job's root is started for later runs.
 */
export async function findLiveSpan(home: string, job: LiveRequest, signal: AbortSignal, start = startInBackground): Promise<LiveSpan | undefined> {
  const registry = join(home, "environments");
  if (!await stat(registry).catch(() => undefined)) return;
  let sha256: Sha256 | undefined;
  for (const record of await entries(registry)) {
    const path = entryPath(registry, record.name, record.kind);
    if (record.kind !== "environment" || !record.jobs) continue;
    if (!active(path)) {
      sha256 ??= await rootDigest(home, job.root, signal);
      if (await rootDigest(home, record.root!, signal).catch(() => undefined) === sha256) await start(path, record.name);
      continue;
    }
    const bytes = await privateRead(recordFile(path)).catch(() => undefined);
    const decoded = bytes && decodeJsonText(bytes.toString());
    // The session wrote this private file. Its ID ties it to this environment.
    const live = decoded?.ok ? decoded.value as unknown as LiveRecord : undefined;
    if (live?.id !== record.id) continue;
    if (live.version !== version) {
      // An update replaced this CLI. The Span of the old one finishes its jobs and the next one starts from the new.
      await retireLiveSpan(path);
      continue;
    }
    const members = suitableMembers(live.members, record, job);
    if (!members.length) continue;
    sha256 ??= await rootDigest(home, job.root, signal);
    if (sha256 === live.root) return { path, record, directory: await workspaceDirectory(path), root: live.root, origin: live.members[0]!, members };
  }
}

export async function liveJobDirectory(span: LiveSpan, job: string) {
  const directory = join(span.directory, job);
  await mkdir(directory, { mode: 0o700 });
  return { directory, async discard() {
    for (const file of ["launch", "command", startedFile, `${startedFile}.new`]) await rm(join(directory, file), { force: true });
    // A copy or input whose export could not be confirmed withdrawn is still in here. Its run has named the path.
    await rmdir(directory).catch(error => { if (field(error, "code") !== "ENOTEMPTY") throw error; });
  } };
}

/**
 * Run one job in the live Span, as runFleet runs one in a guest of its own. Undefined when the Span ended or could not
 * place the job before its command started, so that the caller can boot a guest instead.
 */
export async function runLive(span: LiveSpan, directory: string, requested: RequestedGuest, io: GuestIo, { target, projectGit, copy, inputs, setup, job }: {
  target: string | undefined; projectGit: readonly ProjectGitDirectory[]; copy?: Promise<ProjectCopy>; inputs?: StagedInputs; setup?: ProjectSetup;
  job: Pick<JobContext, "id" | "update" | "exited">;
}): Promise<number | undefined> {
  const { signal, stdout, stderr, report } = io;
  const network = requested.network ?? "isolated";
  let command = requested.command!, cwd = requested.cwd ?? "/", env = requested.env;
  const inGuest = (path: string) => {
    if (contains(span.directory, path)) return join("/workspace", relative(span.directory, path));
    const index = span.record.shares!.findIndex(share => contains(share, path));
    return join(sharePath(index), relative(span.record.shares![index]!, path).split(sep).join("/"));
  };
  const bind = (host: string, target: string, mode: "ro" | "rw" = "ro"): LiveBind => ({ source: inGuest(host), target, mode });
  const binds = projectGit.map(({ host, guest }) => bind(host, guest));
  const staged = await copy;
  const submitted = performance.now();
  if (staged) {
    report(`fabric: copied ${staged.input.files} files, ${staged.input.bytes} bytes in ${staged.stagedMs} ms, sha256 ${staged.input.digest}`);
    command = copiedCommand(command, requested.cwd ?? "/workspace");
    cwd = "/";
    binds.unshift(bind(staged.archiveDirectory, copyArchiveAt));
    if (staged.gitDirectory) {
      env = gitTrust(env);
      binds.push(bind(staged.gitDirectory, "/workspace/.git"));
    }
    if (staged.outputs.length) binds.push(bind(staged.outputsDirectory, copyOutputsAt, "rw"));
  }
  if (inputs) binds.push(bind(inputs.directory, jobInputsAt));
  const guest = `/workspace/${job.id}`;
  if (setup) await stageSetup(setup, join(directory, "setup"));
  await Promise.all([
    writeFile(join(directory, "launch"), launchScript, { mode: 0o600 }),
    writeFile(join(directory, "command"), jobCommandLine(command, { cwd, env, ...defaultSize, ...requested.size, binds, disk: staged && "/workspace",
      isolated: span.record.network === "direct" && network === "isolated",
      ...(setup && { setup: { directory: `${guest}/setup`, base: span.root, script: setup.script, files: setup.files } }) }), { mode: 0o600 }),
  ]);

  const deadline = new AbortController(), settled = new AbortController();
  let startedAt: number | undefined;
  const memberOf = (bootId: string) => span.members.find(member => member.bootId === bootId);
  const placedOn = (member: LiveMember | undefined) => member && { placement: member.name, providers: [member.id] };
  const readStarted = () => readFile(join(directory, startedFile), "utf8").catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const started = (async () => {
    while (!settled.signal.aborted) {
      const bootId = await readStarted();
      if (bootId !== undefined) {
        startedAt = performance.now();
        if (requested.timeoutMs !== undefined) timer = setTimeout(() => deadline.abort(new DOMException("The job reached its timeout.", "TimeoutError")), requested.timeoutMs);
        job.update({ state: "running", ...placedOn(memberOf(bootId)) });
        io.onDispatch?.();
        return;
      }
      await delay(20, undefined, { signal: settled.signal }).catch(() => {});
    }
  })();
  const sink = (write: GuestIo["stdout"]) => new Writable({ write(chunk, _, done) { Promise.resolve(write(chunk)).then(() => done(), done); } });
  let receipt: unknown;
  const alone = span.members[0] === span.origin;
  const pin = target && !alone ? `FABRIC_SPAN_TARGET=${span.members[0]!.name}` : "FABRIC_SPAN=remote";
  try {
    const status = await requestEnvironment(span.path, span.record.id, "exec", AbortSignal.any([signal, deadline.signal]),
      ["/bin/sh", "-c", 'export "$1"; shift; exec /bin/sh "$@"', "fabric", pin, `${guest}/launch`, guest, alone ? "" : span.origin.bootId],
      undefined, sink(stdout), sink(stderr), { id: job.id, signal, output() {}, exited() {},
        update(fields) { if (fields.receipt !== undefined) receipt = fields.receipt; else if (fields.problem) job.update({ problem: fields.problem }); } });
    settled.abort();
    await started;
    const usage = receipt as { cpuMs: number | null; maxRssKiB: number | null; lost?: string };
    const finished = performance.now();
    // A short job can end before the wait above sees its file.
    const bootId = await readStarted();
    const placed = bootId === undefined ? undefined : memberOf(bootId);
    // Before the check below: a guest behind a broken link can still start the command.
    if (usage.lost) {
      const problem = `lost · ${usage.lost}. Check for side effects before retrying.`;
      job.update({ state: "lost", problem, ...placedOn(placed) });
      report(`fabric: ${problem}`);
      return 1;
    }
    // The launcher writes it before it starts the command.
    if (bootId === undefined) return;
    if (!placed) throw new Error("The live Span did not say which machine ran the job.");
    job.exited(status);
    const execMs = finished - (startedAt ?? finished);
    const detail = parseReceipt({ kind: "guest", job: job.id, provider: { id: placed.id, name: placed.name }, backend: placed.backend,
      ...(requested.network && { network }), placement: placed.placement,
      timings: { queuedMs: finished - execMs - submitted, bootMs: 0, execMs, stopMs: 0 }, transfers: [],
      root: { sha256: span.root, cache: "hit" },
      ...(inputs && { inputs: inputs.inputs }), decided: { provider: target ? "pinned" : "first-fit", backend: "provider-rule" } });
    if (!detail.ok) throw new Error(`Invalid live Span receipt at ${detail.error.path}. ${detail.error.message}`);
    job.update({ ...placedOn(placed), ...(staged && { state: "finishing" }) });
    recordReceipt(job, detail.value, usage.cpuMs === null ? undefined : { cpuMs: usage.cpuMs, ...(usage.maxRssKiB !== null && { maxRssKiB: usage.maxRssKiB }) });
    io.receipt?.(detail.value);
    return status;
  } catch (error) {
    signal.throwIfAborted();
    if (deadline.signal.aborted) {
      job.update({ state: "killed", problem: "killed TimeoutError" });
      report("fabric: killed TimeoutError");
      return 1;
    }
    if (await readStarted() === undefined && (error instanceof EnvironmentRefused || error instanceof EnvironmentUnavailable)) return;
    if (!(error instanceof EnvironmentOutcomeUnknown)) throw error;
    job.update({ state: "unknown", problem: errorMessage(error) });
    report(`fabric: ${errorMessage(error)}`);
    return 1;
  } finally {
    settled.abort();
    clearTimeout(timer);
  }
}
