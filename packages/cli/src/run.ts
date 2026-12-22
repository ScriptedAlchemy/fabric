import { createHash } from "node:crypto";
import { writeSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { hostname } from "node:os";
import { parseArgs } from "node:util";
import { guestArchitecture, guestPlatform, jobInputPath, jobInputsAt, MAX_STRING_LENGTH, parseGuestPlatform, parseReceipt } from "@fabric/contract";
import type { GuestArchitecture, ProviderView, Receipt } from "@fabric/contract";
import { wasmGuestMaximumMiB } from "@fabric/contract/membership";
import { pipeJobInput } from "@fabric/contract/peer";
import type { PeerJobWriter } from "@fabric/contract/peer";
import { FabricUnavailableError } from "@fabric/guest/errors";
import { RootArchiveError } from "@fabric/guest/root-image";
import { WorkDiskRefused, WorkDiskUnsupported } from "@fabric/guest/work-disk";
import { errorMessage } from "@fabric/contract/wire";
import type { RunPlan } from "./sdk-task-plan.ts";
import { fleetSources } from "./fleet-config.ts";
import type { FleetSource } from "./fleet-config.ts";
import type { selectSubmission } from "./fleet-selection.ts";
import type { Job, JobContext } from "./jobs.ts";
import { vitestCommand } from "./vitest-guest.ts";
import type { Timing } from "./vitest-plan.ts";
import type { GuestRequest } from "./local.ts";
import type { ProjectCopy } from "./project-copy.ts";
import type { LiveSpan } from "./live-span.ts";
import { parseMountArgument, processMountRefusal } from "./mount-argument.ts";
import { checkInputs, parseInputs } from "./job-inputs.ts";
import type { StagedInputs } from "./job-inputs.ts";
import { parseOutputs } from "./frozen-check.ts";
import { projectDirectory } from "./project.ts";
import { checkProjectGitPlacement, projectGitDirectories, projectGitEnv } from "./project-git.ts";
import type { ProjectGitDirectory } from "./project-git.ts";
import type { ProjectSetup } from "./project-setup.ts";
import { projectConfig, resolveProjectProfile } from "./project-profile.ts";
import { requirements } from "./requirements.ts";
import { duration, guestAdmissionMs, parseNetworkOption, recordDescriptor, reportDescriptor, UsageError } from "./usage.ts";
import { readerClosed, writeOutput } from "./output.ts";
import { exitLine, isolatedNetworkFailure, outputTail } from "./job-summary.ts";

export const guestOptions = {
  mount: { type: "string", multiple: true },
  deadline: { type: "string" },
  cpus: { type: "string" },
  "memory-mib": { type: "string" },
  root: { type: "string" },
  image: { type: "string" },
  platform: { type: "string" },
  cwd: { type: "string" },
  env: { type: "string", multiple: true },
} as const;

const runOptions = {
  ...guestOptions,
  preset: { type: "string" }, local: { type: "boolean" }, distributed: { type: "boolean" }, span: { type: "boolean" }, on: { type: "string" },
  placement: { type: "string" }, "no-profile": { type: "boolean" },
  requires: { type: "string", multiple: true },
  auto: { type: "boolean" }, "dry-run": { type: "boolean" }, json: { type: "boolean" }, network: { type: "string" }, project: { type: "string" }, "no-project": { type: "boolean" },
  "check-providers": { type: "boolean" },
  live: { type: "boolean" }, output: { type: "string", multiple: true }, input: { type: "string", multiple: true },
  "report-fd": { type: "string" }, "record-fd": { type: "string" }, user: { type: "string" }, timeout: { type: "string" },
  stdin: { type: "boolean" }, help: { type: "boolean", short: "h" },
} as const;

const valueFlags = new Set(Object.entries(runOptions).filter(([, option]) => option.type === "string").map(([name]) => "--" + name));

function splitRunArgs(args: string[]) {
  let at = 0;
  for (; at < args.length; at++) {
    const token = args[at]!;
    if (token === "--" || !token.startsWith("-")) break;
    if (valueFlags.has(token)) at++;
  }
  const separator = args[at] === "--";
  return { flags: args.slice(0, at), command: args.slice(at + Number(separator)), separator };
}

type RunArguments = string[] | { flags: string[]; command: string[] };
const automaticOptionRefusal = "Use explicit placement with --mount, --input, --deadline or direct networking.";
const oneGuestInputs = "--input reaches one guest. Remove --distributed or --span, or mount an export on the members with --mount.";
const spanControl = /^(FABRIC_|VITEST|NODE_OPTIONS$|CI$|TMPDIR$)/;

export function parseRunArgs(args: RunArguments, automaticFleet = false) {
  const { flags: options, command, separator } = Array.isArray(args) ? splitRunArgs(args) : { ...args, separator: true };
  let flags;
  try {
    flags = parseArgs({ args: options, options: runOptions }).values;
  } catch (error) {
    throw new UsageError(errorMessage(error));
  }
  if (flags.help) return { help: true } as const;
  if (flags["check-providers"] && !flags["dry-run"]) throw new UsageError("--check-providers requires --dry-run.");
  const placementRequirement = flags.preset === "fleet" || flags.distributed ? undefined : flags.requires;
  const selected = [flags.auto, flags.preset, flags.local, flags.distributed, flags.span, flags.on, flags.placement, placementRequirement]
    .filter(value => value !== undefined);
  if (selected.length > 1) {
    throw new UsageError("Choose one of --auto, --local, --distributed, --span, --on NAME, --preset, --requires or --placement project.");
  }
  if (flags.placement !== undefined && flags.placement !== "project") throw new UsageError("Use --placement project to select providers from fabric.ts.");
  const useProjectPlacement = flags.placement === "project";
  const automaticConflict = flags.mount !== undefined || flags.input !== undefined || flags.deadline !== undefined || flags.network === "direct";
  if (flags.auto && automaticConflict) throw new UsageError(automaticOptionRefusal);
  if (flags.on === "") throw new UsageError("--on needs a provider name or ID.");
  if (flags.span) {
    if (!vitestCommand(command)) {
      throw new UsageError("--span runs pnpm test or corepack pnpm test without arguments.");
    }
    if (flags.stdin || flags.mount) throw new UsageError("--span takes no --stdin or --mount.");
    if (flags.input) throw new UsageError(oneGuestInputs);
    if (flags.env?.some(entry => spanControl.test(entry.split("=", 1)[0]!))) throw new UsageError("--span sets FABRIC_*, VITEST*, NODE_OPTIONS, CI and TMPDIR itself.");
    if (flags["no-project"] && flags.root === undefined && flags.image === undefined) {
      throw new UsageError("--span --no-project needs a prepared --root or --image holding the project.");
    }
  }
  const network = parseNetworkOption(flags.network);
  const needs = flags.requires && requirements(flags.requires);
  const standalone = automaticFleet && !selected.length && flags["no-project"] && !flags.mount && network !== "direct";
  const preset = flags.preset ?? (standalone || flags.on || flags.distributed || flags.span || useProjectPlacement || needs ? "fleet" : "local");
  if (preset !== "local" && preset !== "portable" && preset !== "fleet") throw new UsageError(`Unknown preset "${preset}". Use local, portable, or fleet.`);
  if (flags.project === "" || flags.project && flags["no-project"]) throw new UsageError("Choose --project DIR or --no-project.");
  if (flags.json && !flags["dry-run"]) throw new UsageError("Use --json with --dry-run. Run output goes to stdout, reports to stderr and the receipt to --report-fd.");
  const implicitProject = Array.isArray(args) && !flags.project && command.length > 0 && !flags["no-project"] && !flags.mount && preset !== "portable";
  const needsAccess = implicitProject && separator && !flags.span;
  const project = flags.project ?? (implicitProject && !needsAccess ? "." : undefined);
  const profile = !!project && preset !== "portable" && !flags["no-profile"];
  if (flags.live && !project) throw new UsageError("--live needs a project directory.");
  if (flags.output && flags.live) throw new UsageError("--output reads files from a project copy. Remove --live.");
  const outputs = parseOutputs(flags.output ?? []);
  if (flags["no-profile"] && (!project || useProjectPlacement)) {
    throw new UsageError("Use --no-profile with a project directory and without --placement project.");
  }
  const parsed = parseGuestArguments(flags, preset, command, profile);
  const inputs = parseInputs(flags.input ?? []);
  if (inputs.length && flags.distributed) throw new UsageError(oneGuestInputs);
  const overInputs = (at: string) => at === jobInputsAt || at.startsWith(jobInputsAt + "/") || jobInputsAt.startsWith(at + "/");
  if (inputs.length && [...parsed.mounts.map(m => m.at), ...parsed.localMounts.map(m => m.guest)].some(overInputs)) {
    throw new UsageError(`--input already occupies ${jobInputsAt}. Mount the export somewhere else.`);
  }
  if (flags.network !== undefined) parsed.request.network = network;
  const reportFd = reportDescriptor(flags["report-fd"]) ?? 2;
  const recordFd = recordDescriptor(flags["record-fd"], reportFd);
  if (needsAccess) {
    throw new UsageError("Before --, pass --project . to include this directory or --no-project to run without it.");
  }
  if (useProjectPlacement && !project) throw new UsageError("--placement project needs a project directory. Pass --project DIR.");
  if (project) {
    if ([...parsed.mounts.map(m => m.at), ...parsed.localMounts.map(m => m.guest)].some(at => at === "/workspace" || at.startsWith("/workspace/"))) {
      throw new UsageError("The project already occupies /workspace.");
    }
    parsed.request.cwd ??= "/workspace";
    if (preset === "local") parsed.localMounts.push({ host: resolve(project), guest: "/workspace", readOnly: false });
  }
  return { help: false, dryRun: !!flags["dry-run"], checkProviders: !!flags["check-providers"], json: !!flags.json, preset, project, auto: !!flags.auto, network, distributed: !!(flags.distributed || flags.span), span: !!flags.span, target: flags.on,
    implicitPlacement: selected.length === 0, useProjectPlacement, automaticConflict, profile, needs,
    defaultDeadline: flags.deadline === undefined, live: !!flags.live, outputs, inputs,
    stdin: flags.stdin, reportFd, recordFd, ...parsed } as const;
}

type GuestFlags = { [K in keyof typeof guestOptions]?: typeof guestOptions[K] extends { multiple: true } ? string[] : string }
  & { user?: string; timeout?: string };
export type RequestedGuest = Omit<GuestRequest, "command"> & { command?: GuestRequest["command"] };
export type CacheEnvironment = (platform: `linux/${string}`) => Promise<Record<string, string>>;

const platformNeedsRuntime = "--platform selects the platform of an --image or --root.";

export function parseGuestSize(flags: { cpus?: string | undefined; "memory-mib"?: string | undefined }, prefix = "") {
  const size: GuestRequest["size"] = {};
  for (const [flag, key, minimum] of [["cpus", "cpus", 1], ["memory-mib", "memoryMiB", 64]] as const) {
    const value = flags[flag];
    if (value === undefined) continue;
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < minimum) {
      throw new UsageError(`--${prefix}${flag} needs a whole number of at least ${minimum}.`);
    }
    size[key] = Number(value);
  }
  return size;
}

export function parseGuestArguments(flags: GuestFlags, preset: "local" | "portable" | "fleet", [file, ...argv]: string[], projectImagePending = false) {
  const mounts = [];
  const localMounts = [];
  for (const argument of flags.mount ?? []) {
    const separator = argument.indexOf(":");
    const source = separator < 0 ? argument : argument.slice(0, separator);
    if (source.includes("/") || source === "." || source === "..") {
      const parts = /^([^:]+):(\/[^:]+)(?::(ro|rw))?$/.exec(argument);
      if (!parts || parts[1]!.includes("\0") || parts[2]!.includes("\0") ||
          parts[2]!.slice(1).split("/").some(part => !part || part === "." || part === "..")) {
        throw new UsageError("Use --mount ./directory:/guest/path[:ro|rw] for a live local directory.");
      }
      localMounts.push({ host: parts[1]!, guest: parts[2]!, readOnly: parts[3] === "ro" });
    } else {
      try { mounts.push(parseMountArgument(argument)); }
      catch (error) { throw new UsageError(errorMessage(error)); }
    }
  }
  if (localMounts.length && preset !== "local") {
    throw new UsageError("A live local directory mount needs --preset local. Fleet jobs mount Fabric exports by name.");
  }
  const { root, image, cwd, user } = flags;
  if (root === "") throw new UsageError("--root needs an archive path.");
  if (image !== undefined && (!image || /[\s\0]/.test(image))) throw new UsageError("--image needs a Docker image reference.");
  if (root !== undefined && image !== undefined) throw new UsageError("Choose either --image or --root.");
  if (root !== undefined || image !== undefined) {
    if (preset === "portable") throw new UsageError(`The portable preset runs a wasm guest, which cannot start from ${image === undefined ? "a root archive" : "a Docker image"}. Use the local or fleet preset.`);
  }
  let architecture: GuestArchitecture | undefined;
  if (flags.platform !== undefined) {
    if (root === undefined && image === undefined && !projectImagePending) throw new UsageError(platformNeedsRuntime);
    const parsed = parseGuestPlatform(flags.platform);
    if (!parsed.ok) throw new UsageError("--platform needs linux/ARCH, such as linux/arm64 or linux/amd64.");
    architecture = parsed.value;
    if (preset === "local" && architecture !== hostArchitecture) {
      throw new UsageError(`A local native VM runs ${guestPlatform(hostArchitecture)} guests. Use --preset fleet for ${flags.platform}.`);
    }
  }
  if (mounts.length && preset !== "fleet") throw new UsageError(processMountRefusal);
  if (flags.deadline !== undefined && preset !== "fleet") throw new UsageError("--deadline applies only to --preset fleet.");
  const deadlineMs = flags.deadline === undefined ? guestAdmissionMs(root !== undefined || image !== undefined) : duration("deadline", flags.deadline);
  if (cwd !== undefined && !cwd.startsWith("/")) throw new UsageError("--cwd needs an absolute path in the guest.");
  if (user === "") throw new UsageError("--user needs a user name or a numeric uid.");
  const env = flags.env?.map(entry => {
    const equals = entry.indexOf("=");
    if (equals < 1) throw new UsageError("--env needs KEY=VALUE.");
    return [entry.slice(0, equals), entry.slice(equals + 1)] as const;
  });
  const size = parseGuestSize(flags);
  if (preset === "portable" && (size.memoryMiB ?? 0) > wasmGuestMaximumMiB) {
    throw new UsageError(`The portable preset runs a wasm guest, which takes at most ${wasmGuestMaximumMiB} MiB. Use the local or fleet preset for a larger guest.`);
  }
  if (!file && (image === undefined || file === "")) throw new UsageError("Pass a Linux command after --.");
  const request: RequestedGuest = {
    ...(file && { command: [file, ...argv] }), size, ...(root !== undefined && { root }), ...(cwd !== undefined && { cwd }),
    ...(env && { env: Object.fromEntries(env) }), ...(user !== undefined && { user }),
    ...(flags.timeout !== undefined && { timeoutMs: duration("timeout", flags.timeout) }) };
  return { request, image, architecture, localMounts, mounts, deadlineMs };
}

/** The instruction set of this host, which is the only one its native VM runs. */
export const hostArchitecture = guestArchitecture(process.arch);

/** Apply a Docker image's defaults, for the platform the guest will run, to the request. */
export async function resolveGuestRequest(requested: RequestedGuest, source: { reference: string; platform: `linux/${string}` } | undefined,
  signal: AbortSignal) {
  const container = source === undefined ? undefined : await import("./container-image.ts");
  const image = container && await container.inspectContainerImage(source!.reference, source!.platform, signal);
  const command = requested.command ?? image?.command;
  if (!command) throw new UsageError(`Image ${source?.reference} has no default command. Pass a Linux command after --.`);
  const request: GuestRequest = { ...requested, command };
  if (image) {
    if (!requested.cwd && image.cwd) request.cwd = image.cwd;
    request.env = { ...image.env, ...requested.env };
    const user = await container!.imageUser(image, requested.user ?? image.user, signal);
    if (user !== undefined) request.user = user;
  }
  return { request, image, container };
}

type Submission = Awaited<ReturnType<typeof selectSubmission>>;
type ParsedRun = Extract<ReturnType<typeof parseRunArgs>, { help: false }>;

function checkFleetCommand(command: readonly string[], configured: boolean) {
  for (const [index, value] of command.entries()) {
    if (value.length <= MAX_STRING_LENGTH) continue;
    const item = (index === 0 ? "Executable path" : `Argument ${index}`) + (configured ? " of prepare in fabric.ts" : "");
    const hint = index === 0 ? "Use a shorter path." : configured ? "Move the value into a project file."
      : `Pass the value as a file with --input FILE and read ${jobInputsAt}/NAME in the command.`;
    throw new UsageError(`${item} is ${value.length} UTF-16 code units long. The fleet limit is ${MAX_STRING_LENGTH}. ${hint}`);
  }
}

async function planRun(options: ParsedRun, action: "run" | "prepare", cancelled: AbortSignal) {
  const { fabricHome } = await import("@fabric/provider/provider-identity");
  const original = options.request.command;
  if (action === "prepare" && (!options.profile || !options.project || original?.length !== 1 || options.distributed || options.auto || options.preset === "portable")) {
    throw new UsageError("Use fabric prepare [--project DIR] [--on NAME] TOOL with a single project tool, such as npm.");
  }
  let program = basename(original?.[0] ?? "image");
  let sized: readonly string[] | undefined = original;
  let projectReason: string | undefined;
  let projectAuto = false;
  let projectCache = false;
  let setup: ProjectSetup | undefined;
  let members: string[] | undefined;
  let memberNames: string[] | undefined;
  let projectGit: ProjectGitDirectory[] | undefined;
  if (options.project) {
    const directory = await projectDirectory(options.project);
    if (options.preset === "local") options.localMounts.at(-1)!.host = directory;
    options = { ...options, project: directory };
    projectGit = await projectGitDirectories(directory);
    const explicitRuntime = options.image !== undefined || options.request.root !== undefined;
    const profile = original && options.profile
      ? await resolveProjectProfile(directory, original, action, explicitRuntime) : undefined;
    const config = profile ?? (options.profile ? await projectConfig(directory) : undefined);
    projectCache = config?.cache === true;
    if (config?.setup && action === "run") setup = await (await import("./project-setup.ts")).findSetup(directory, config.setup);
    if (profile) {
      if (options.architecture && !explicitRuntime && !profile.image) throw new UsageError(platformNeedsRuntime);
      if (profile.image) options = { ...options, image: profile.image };
      options.request.command = profile.argv;
      if (profile.env) options.request.env = { ...profile.env, ...options.request.env };
      if (action === "prepare") {
        program = basename(profile.program);
        sized = profile.argv.slice(profile.argv.indexOf(profile.program));
      }
      if (profile.cpus !== undefined) options.request.size.cpus ??= profile.cpus;
      if (profile.memoryMiB !== undefined) options.request.size.memoryMiB ??= profile.memoryMiB;
      projectReason = profile.reason;
    }
    if (options.useProjectPlacement) {
      const placement = config?.placement;
      if (!placement) throw new UsageError("--placement project needs a placement in fabric.ts.");
      if (placement === "auto") {
        if (options.automaticConflict) throw new UsageError(automaticOptionRefusal);
        projectAuto = true;
      } else if (placement !== "fleet" && "on" in placement) options = { ...options, target: placement.on };
      else if (placement !== "fleet" && "requires" in placement) options = { ...options, needs: requirements(placement.requires) };
      else if (placement !== "fleet") {
        members = placement.span;
        options = { ...options, distributed: true };
      }
    }
    if (profile?.image && options.defaultDeadline) options = { ...options, deadlineMs: guestAdmissionMs(true) };
    if (projectGit) options.request.env = projectGitEnv(projectGit, options.request.env);
  }
  if (options.inputs.length && options.distributed) throw new UsageError(oneGuestInputs);
  await checkInputs(options.inputs);
  const { needs } = options;
  if (needs?.architecture && options.architecture && needs.architecture !== options.architecture) {
    throw new UsageError("The requested architecture conflicts with --platform.");
  }
  if (needs?.backend === "wasm" && (options.image || options.request.root)) throw new UsageError("A guest image needs native execution.");
  if (needs?.architecture) options = { ...options, architecture: needs.architecture };
  if (sized && options.preset === "fleet" && !options.distributed && !projectAuto) checkFleetCommand(sized, action === "prepare");
  let rootBytes: number | undefined;
  let rootDeadline: number | undefined;
  if (options.request.root !== undefined) {
    const { readLocalRoot } = await import("./root-architecture.ts");
    rootDeadline = performance.now() + options.deadlineMs;
    const { architecture: built, bytes } = await readLocalRoot(options.request.root, rootDeadline, cancelled);
    rootBytes = bytes;
    if (built && options.architecture && built !== options.architecture) {
      throw new UsageError(`${options.request.root} holds ${guestPlatform(built)} programs, which cannot run as ${guestPlatform(options.architecture)}.`);
    }
    if (built && options.preset === "local" && built !== hostArchitecture) {
      throw new UsageError(`${options.request.root} holds ${guestPlatform(built)} programs. A local native VM runs ${guestPlatform(hostArchitecture)} guests. Use --preset fleet.`);
    }
    if (built) options = { ...options, architecture: built };
  }
  if (options.implicitPlacement && options.network === "direct" && !options.image && !options.request.root &&
      options.localMounts.length === (options.project ? 1 : 0)) {
    options = { ...options, preset: "portable", localMounts: [] };
  }
  const { network: _network, ...work } = options.request;
  const primaryOnly = !!options.project || options.mounts.length > 0 || options.inputs.length > 0 || options.network === "direct";
  const isolatedFleet = options.preset === "fleet" && !options.distributed && !primaryOnly;
  const invocation = { ...work, ...(options.live && { live: true }), ...(options.outputs.length && { outputs: options.outputs }), ...(options.inputs.length && { inputs: options.inputs.map(input => input.name) }), ...(projectCache && { projectCache }), ...((isolatedFleet || options.stdin) && { stdin: !!options.stdin }), ...(options.span && { span: true }) };
  const workload = createHash("sha256").update(JSON.stringify([options.project, invocation,
    options.image, options.architecture, options.network])).digest("hex");
  let reason = options.target ? "Pinned to the requested provider." : options.span ? "Vitest files and cases split across ready native members."
    : options.distributed ? "Distributed execution requested for eligible child processes."
    : options.preset === "fleet" ? "The scheduler selects a ready provider with capacity." : "Running on this machine in a Linux guest.";
  if (options.auto || projectAuto) {
    const { automaticPlacement, automaticProjectPlacement } = await import("./placement.ts");
    const { readHistory } = await import("./jobs.ts");
    using previous = await readHistory(fabricHome());
    const jobs = previous?.list() ?? [];
    const native = !!(options.image || options.request.root);
    const choice = projectAuto
      ? await automaticProjectPlacement(jobs, workload, options.request.size,
        { native, architecture: options.architecture, allowSpan: action === "run" })
      : await automaticPlacement(jobs, workload, options.request.size, native, options.architecture);
    if (projectAuto) cancelled.throwIfAborted();
    reason = choice.reason;
    if (choice.mode === "span") {
      members = choice.members.map(member => member.id);
      memberNames = choice.members.map(member => member.name);
      options = { ...options, preset: "fleet", distributed: true, localMounts: [] };
    } else if (choice.mode === "fleet") {
      if (sized) checkFleetCommand(sized, action === "prepare");
      options = { ...options, architecture: choice.architecture };
    } else if (projectAuto) {
      if (options.architecture && options.architecture !== hostArchitecture) {
        throw new UsageError(`${reason} A local native VM runs ${guestPlatform(hostArchitecture)} guests. Select a ready provider for ${guestPlatform(options.architecture)}.`);
      }
      reason += " Running locally.";
      options = { ...options, preset: "local", localMounts: [{ host: options.project!, guest: "/workspace", readOnly: false }] };
    }
  }
  if (options.useProjectPlacement) reason += " Using placement from fabric.ts.";
  if (needs) reason += ` Requires ${needs.terms.join(", ")}.`;
  if (projectReason) reason += " " + projectReason;
  if (setup) reason += ` The command starts on the result of ${setup.script}, which runs once for its contents and ${setup.files.length} named files.`;
  const mode = options.distributed ? "span" : options.preset;
  const placement = options.target ?? mode;
  const gitMounts = projectGit ?? [];
  if (options.project) {
    checkProjectGitPlacement(options.project, gitMounts,
      [...options.localMounts.map(mount => mount.guest), ...options.mounts.map(mount => mount.at)], options.distributed);
  }
  const access = !options.project ? undefined : options.span ? "ro"
    : mode === "fleet" && !options.live && action === "run" ? "copy" : "rw";
  if (options.outputs.length && access !== "copy") throw new UsageError("--output needs a project copy, which only a single fleet guest uses.");
  if (access === "copy") reason += " The guest runs on a copy of the project on its own disk and its writes are discarded.";
  const spec = { program, placement, reason, workload, mode, network: options.network, requested: options.request.size } as const;
  return { options, spec, members, memberNames, gitMounts, access, projectCache, primaryOnly, rootBytes, rootDeadline, setup } as const;
}

type PlannedRun = Awaited<ReturnType<typeof planRun>>;

async function previewRun({ options, spec, members, memberNames, gitMounts, access, primaryOnly }: PlannedRun,
  sources: readonly FleetSource[], cancelled: AbortSignal, action: "run" | "prepare") {
  const { program, mode, placement, reason } = spec;
  const named = [...options.target === undefined ? [] : [options.target], ...members ?? []];
  const fleet = mode === "fleet" || mode === "span";
  if (options.checkProviders && (action !== "run" || !fleet)) {
    throw new UsageError("--check-providers applies to a fleet or Span run. Use --preset fleet, --on PROVIDER or --distributed.");
  }
  const snapshot = options.checkProviders
    ? await (await import("./live-plan.ts")).livePlan(
      mode === "fleet" && (!primaryOnly || options.target) ? sources : sources.slice(0, 1),
      { ...options, names: named, primaryOnly }, cancelled)
    : undefined;
  if (!snapshot && named.length && fleet) await checkProviderNames(named, sources);
  const { request, network, project, image, localMounts, mounts } = options;
  const filesystem = image ?? request.root ?? "stock Linux";
  const { cpus, memoryMiB } = request.size;
  const files: RunPlan["files"] = [];
  for (const m of localMounts) files.push({ source: m.host, at: m.guest, mode: m.readOnly ? "ro" : "rw" });
  for (const m of mounts) files.push({ source: m.export, at: m.at, mode: m.mode });
  if (project && options.preset !== "local" && access) files.push({ source: project, at: "/workspace", mode: access });
  if (project && access === "copy") {
    const git = join(project, ".git");
    if ((await lstat(git).catch(() => undefined))?.isDirectory()) files.push({ source: git, at: "/workspace/.git", mode: "ro" });
  }
  for (const { host, guest } of gitMounts) files.push({ source: host, at: guest, mode: "ro" });
  for (const { name, path } of options.inputs) files.push({ source: resolve(path), at: jobInputPath(name), mode: "ro" });
  const platform = options.architecture ? guestPlatform(options.architecture)
    : mode === "portable" || options.span ? "linux/arm64"
    : mode === "local" && (image || request.root || hostArchitecture === "arm64") ? guestPlatform(hostArchitecture) : undefined;
  const plan: RunPlan = { program, mode, placement, ...(members && { members }), reason, filesystem, files, access: access ?? "none", network,
    ...(platform && { platform }), ...(request.timeoutMs !== undefined && { timeoutMs: request.timeoutMs }),
    ...(fleet && { deadlineMs: options.deadlineMs }), ...(options.outputs.length && { outputs: options.outputs }),
    verification: !snapshot ? "unchecked" : snapshot.eligibility.length ? "snapshot" : "unavailable",
    ...(snapshot && { eligibility: snapshot.eligibility }), ...(snapshot?.warnings.length && { warnings: snapshot.warnings }),
    requested: request.size, ...(request.cwd !== undefined && { cwd: request.cwd }), tracked: true };
  if (options.json) console.log(JSON.stringify(plan));
  else {
    const providers = options.target ?? (memberNames ?? members)?.join(", ");
    console.log(`${program} · ${mode} guest${providers ? " on " + providers : ""} · ${filesystem}`);
    console.log(reason);
    console.log(`${cpus ?? (options.preset === "fleet" ? 1 : "available")} CPUs · ${memoryMiB ?? "up to 2048"} MiB per guest · ${network} network`);
    for (const file of files) console.log(`${file.source} → ${file.at} (${file.mode === "copy" ? "private copy" : file.mode === "ro" ? "read-only" : "read-write"})`);
    if (!files.length) console.log("No project files mounted.");
    if (plan.outputs) console.log(`Publish on success to artifacts/JOB in your Fabric home · ${plan.outputs.join(", ")}`);
    if (platform) console.log("Guest platform", platform);
    if (plan.deadlineMs !== undefined) console.log("Queue deadline", durationText(plan.deadlineMs));
    if (plan.timeoutMs !== undefined) console.log("Requested timeout", durationText(plan.timeoutMs));
    for (const warning of plan.warnings ?? []) console.log(warning);
    if (fleet) console.log(plan.verification === "unchecked" ? "Provider capacity unchecked. Add --check-providers to sample offers."
      : plan.verification === "unavailable" ? "Provider offers unavailable." : "Provider snapshot");
    for (const row of plan.eligibility ?? []) {
      console.log([row.name, row.verdict, row.platform, row.backend, row.why,
        row.availableJobs !== undefined && `${row.availableJobs} matching ${row.availableJobs === 1 ? "job fits" : "jobs fit"} now`,
        row.effectiveTimeoutMs !== undefined && "up to " + durationText(row.effectiveTimeoutMs),
        row.rootSizePending && "root staging size pending"].filter(Boolean).join(" · "));
    }
    if (mode === "span" && snapshot) console.log("A Span needs at least two providers. Every explicitly selected member must be able to start.");
    console.log("Plan only. Admission, image and file access are checked at launch.");
  }
  return 0;
}

export async function run(args: RunArguments, cancelled: AbortSignal, help: () => void, action: "run" | "prepare" = "run") {
  const { fabricHome } = await import("@fabric/provider/provider-identity");
  const sources = await fleetSources(fabricHome());
  const parsed = parseRunArgs(args, sources.length > 1);
  if (parsed.help) {
    help();
    return 0;
  }
  const plan = await planRun(parsed, action, cancelled);
  if (plan.options.dryRun) return previewRun(plan, sources, cancelled, action);

  const { options, spec, primaryOnly, projectCache } = plan;
  const { workload, mode } = spec;
  const { history } = await import("./jobs.ts");
  using store = await history();
  const previous = options.span ? vitestHistory(store.list(), workload) : undefined;
  let selected: Submission;
  const live = mode === "fleet" && action === "run" ? await liveSpanFor(plan, fabricHome(), cancelled) : undefined;
  if (plan.setup && !live) {
    throw new UsageError("The setup in fabric.ts runs in a live Span, and none can take this run now. Create one with fabric env create NAME --jobs, or pass --no-profile to run without the setup. A Span that was down is starting, so try again in a minute.");
  }
  if (!live && sources.length > 1 && mode === "fleet") {
    const { selectSubmission, typicalExecMs } = await import("./fleet-selection.ts");
    const execMs = options.target || primaryOnly || options.stdin ? undefined : typicalExecMs(store.list(), workload);
    selected = await selectSubmission(sources, {
      size: options.request.size, target: options.target, architecture: options.architecture, needs: options.needs,
      native: !!(options.image || options.request.root), rootBytes: plan.rootBytes, stdin: !!options.stdin,
      primaryOnly, execMs,
    }, cancelled);
  }
  let cacheEnv: CacheEnvironment | undefined;
  if (projectCache && options.project) {
    const directory = options.project;
    const { ensureProjectCache, projectCacheEnv } = await import("./project-cache.ts");
    cancelled.throwIfAborted();
    await ensureProjectCache(directory);
    cacheEnv = async platform => ({ ...await projectCacheEnv(directory, platform), ...options.request.env });
  }
  const cache = options.image || options.request.root ? await import("./storage.ts") : undefined;
  const policy = cache?.cachePolicy();
  const reports = runReporter(options.reportFd);
  try {
    const jobSpec = live ? { ...spec, reason: `${spec.reason} It runs beside other jobs in the live Span ${live.record.name}.` } : selected ? { ...spec, reason: spec.reason + " " + selected.reason } : spec;
    return await reports.finish(store, cancelled, store.track(jobSpec, cancelled, job =>
      execute(plan, reports.started(job), reports, { selected, cacheEnv, previous, live }), options.recordFd));
  } finally {
    if (cache && policy) {
      await cache.manageCache(fabricHome(), policy, false).catch(error => reports.report(`fabric: cache cleanup failed ${error.message}`));
    }
  }
}

/** The running live Span that can take this run, or undefined when it needs a guest of its own. */
async function liveSpanFor({ options, gitMounts, projectCache }: PlannedRun, home: string, signal: AbortSignal) {
  const { request, project } = options;
  if (!request.root || !request.command || request.user !== undefined || options.stdin || options.live || options.mounts.length || projectCache) return;
  const directories = gitMounts.map(mount => mount.host);
  if (project) {
    const git = join(project, ".git");
    if ((await lstat(git).catch(() => undefined))?.isDirectory()) directories.push(git);
  }
  const { findLiveSpan } = await import("./live-span.ts");
  return findLiveSpan(home, { root: request.root, network: options.network, size: request.size, target: options.target,
    needs: options.needs, architecture: options.architecture, directories }, signal);
}

/** Lines about a run go to stderr, or to --report-fd, which also takes the JSON receipt. */
export function runReporter(fd: number) {
  let midLine = false;
  let id: string | undefined;
  return {
    started<T extends { id: string }>(job: T) { id = job.id; return job; },
    /** Start the next line on its own when guest stderr ended without a newline. */
    stderr(chunk: Uint8Array) { if (chunk.length) midLine = chunk.at(-1) !== 10; },
    report(line: string) {
      if (fd === 2) {
        process.stderr.write(`${midLine ? "\n" : ""}${line}\n`);
        midLine = false;
      } else writeSync(fd, line + "\n");
    },
    receipt: fd === 2 ? undefined : (receipt: unknown) => { writeSync(fd, `fabric: receipt ${JSON.stringify(receipt)}\n`); },
    /**
     * End the run with its exit line, after any problem that ended it. A signal leaves the exit status to the caller;
     * any other failure is reported here, so the exit line stays last.
     */
    async finish(store: { find(id: string): Job }, cancelled: AbortSignal, tracked: Promise<number>) {
      const line = () => { if (id) this.report(exitLine(store.find(id))); };
      try {
        const status = await tracked;
        line();
        return status;
      } catch (error) {
        if (!cancelled.aborted) this.report(`fabric: ${errorMessage(error)}`);
        line();
        if (cancelled.aborted) throw error;
        return error instanceof UsageError || error instanceof RootArchiveError ? 2 : 1;
      }
    },
  };
}

/** A dry run refuses a provider name the running fleet does not know, and plans anyway when no provider answers. */
async function checkProviderNames(names: readonly string[], sources: readonly FleetSource[]) {
  let views: readonly ProviderView[];
  try {
    views = sources.length > 1
      ? (await (await import("./fleet-selection.ts")).fleetMembers(sources)).providers.map(member => member.view)
      : (await (await import("./enrollment.ts")).discoverMembership()).registry.list();
  } catch (error) {
    console.error(`fabric: could not check provider ${names.join(", ")} before launch. ${errorMessage(error)}`);
    return;
  }
  const { namedReadyProvider } = await import("./provider-names.ts");
  for (const name of names) namedReadyProvider(views, name);
}

export function vitestHistory(jobs: readonly Job[], workload: string): readonly Timing[] {
  const latest = jobs.filter(job => job.workload === workload && job.finished !== undefined)
    .sort((a, b) => b.finished! - a.finished!)[0];
  return latest?.state === "succeeded" ? latest.vitest?.timings ?? [] : [];
}

export function recordReceipt(job: Pick<JobContext, "update">, receipt: Receipt, usage?: { cpuMs: number; maxRssKiB?: number }) {
  if (receipt.kind === "guest") {
    const { provider, backend, placement, timings } = receipt;
    job.update({ receipt, resources: [{ provider: provider.name, backend: backend.kind,
      cpus: placement.onlineCpus, memoryMiB: placement.memoryMiB, execMs: timings.execMs, ...usage }] });
  } else {
    job.update({ receipt });
  }
}

async function execute({ options, access, members, gitMounts, rootDeadline, setup }: PlannedRun, job: JobContext, reports: ReturnType<typeof runReporter>,
  { selected, cacheEnv, previous, live }: {
    selected: Submission;
    live: LiveSpan | undefined;
    cacheEnv: CacheEnvironment | undefined;
    previous: readonly Timing[] | undefined;
  }) {
  const { request: requested, image: reference, architecture, preset, localMounts, reportFd, mounts, deadlineMs } = options;
  const stdioError = new AbortController();
  const signal = AbortSignal.any([job.signal, stdioError.signal]);
  let reading = false;
  const onStdin = options.stdin ? (writer: PeerJobWriter) => {
    reading = true;
    void pipeJobInput(process.stdin, writer).catch(error => {
      if (!(error instanceof Error) || error.name !== "JobStdinClosed") stdioError.abort(error);
    });
  } : undefined;
  // A reader that exits, as head does, stops the local copy only. The guest keeps running and the job log keeps filling.
  const closed = new Set<"stdout" | "stderr">();
  const tail = outputTail();
  const write = async (name: "stdout" | "stderr", chunk: Uint8Array) => {
    tail.push(chunk);
    job.output(chunk);
    const stream = process[name];
    try {
      await writeOutput(stream, chunk, signal);
    } catch (error) {
      stdioError.abort(error);
      throw error;
    }
    if (readerClosed(stream) && !closed.has(name)) {
      closed.add(name);
      job.update({ readerClosed: [...closed] });
    }
  };
  const stdout = (chunk: Uint8Array) => write("stdout", chunk);
  const stderr = (chunk: Uint8Array) => {
    if (!chunk.length) return;
    reports.stderr(chunk);
    return write("stderr", chunk);
  };
  const { report, receipt: reportReceipt } = reports;
  const imageHint = () => {
    if (requested.root && reportFd === 2) {
      report("fabric: Check PATH. If the tool is missing, add it to setup() and rebuild with fabric image build RECIPE.mjs --out ROOT.tar --replace.");
    }
  };
  const project = access === "copy" ? `${options.project} copied to /workspace on the guest's disk; writes stay in the guest`
    : access ? `${options.project} mounted ${access === "ro" ? "read-only" : "read-write"} at /workspace` : "no automatic project mount";
  report(`fabric: job ${job.id} · guest · ${project}`);
  for (const { host, guest } of gitMounts) report(`fabric: Git directory ${host} mounted read-only at ${guest}`);
  if (options.network === "direct") report("fabric: direct networking requested. Guests can initiate outbound connections through their hosts.");
  let dispatched = false;
  const io = { signal, stdout, stderr, report, ...(reportReceipt && { receipt: reportReceipt }), onMissingCommand: imageHint, ...(onStdin && { onStdin }),
    onDispatch() {
      if (dispatched) return;
      dispatched = true;
      job.update({ state: "running" });
    },
  };

  let staged: StagedInputs | undefined;
  let folder: { directory: string; discard(): Promise<void> } | undefined;
  try {
    const status = await guest();
    const network = isolatedNetworkFailure(options.network, status !== 0, tail.bytes);
    if (network) report(`fabric: ${network}`);
    return status;
  } finally {
    if (reading) process.stdin.destroy();
    // A fleet guest read its inputs through an export, which must be gone before the staged files are.
    const kept = await staged?.discard(preset === "fleet");
    if (kept) report(`fabric: kept ${kept} because its export could not be confirmed withdrawn.`);
    await folder?.discard();
  }

  async function guest() { try {
    const { fabricHome } = await import("@fabric/provider/provider-identity");
    const home = selected?.home ?? fabricHome();
    if (live) folder = await (await import("./live-span.ts")).liveJobDirectory(live, job.id);
    if (options.inputs.length) staged = await (await import("./job-inputs.ts")).stageInputs(home, job.id, options.inputs, signal, folder?.directory);
    for (const { name, bytes, sha256 } of staged?.inputs ?? []) report(`fabric: input ${jobInputPath(name)} · ${bytes} bytes · sha256 ${sha256}`);
    const { id } = preset === "fleet" ? { id: undefined } : await (await import("@fabric/provider/provider-identity")).providerIdentity().catch(error => {
      throw new Error(`Could not initialize Fabric provider identity. ${errorMessage(error)}`, { cause: error });
    });
    signal.throwIfAborted();
    if (preset === "fleet") {
      const { runFleet } = await import("./fleet.ts");
      const fleet = (staging?: Promise<ProjectCopy>) => runFleet(requested, reference, architecture, io, {
        ...(selected && { home: selected.home }), mounts, deadlineMs, ...(rootDeadline !== undefined && { rootDeadline }), target: selected?.id ?? options.target, distributed: options.distributed,
        ...(members && { members }), ...(options.needs && { needs: options.needs }), ...(cacheEnv && { cacheEnv }), project: options.project, projectGit: gitMounts, stdin: !!options.stdin, job,
        ...(previous && { vitest: { previous, verified: result => job.update({ vitest: result }) } }), ...(staging && { copy: staging }),
        ...(staged && { inputs: staged }) });
      const start = async (copy?: Promise<ProjectCopy>) => {
        const status = live && folder ? await (await import("./live-span.ts")).runLive(live, folder.directory, requested, io,
          { target: options.target, projectGit: gitMounts, job, ...(copy && { copy }), ...(staged && { inputs: staged }), ...(setup && { setup }) }) : undefined;
        if (setup && status === undefined) throw new Error("The live Span ended before the command started. Nothing ran. Run it again to use the next one.");
        // The live Span ended before it started the command. The job gets a guest of its own.
        return status ?? await fleet(copy);
      };
      if (access !== "copy") return await start();
      const { runOnCopy } = await import("./project-copy.ts");
      return await runOnCopy(home, options.project!, options.outputs, job, report, signal, start, folder?.directory);
    }
    const { request, image } = await resolveGuestRequest(requested,
      reference === undefined ? undefined : { reference, platform: guestPlatform(hostArchitecture) }, signal);
    const requestFor = async (platform: `linux/${string}`) => cacheEnv
      ? { ...request, env: { ...request.env, ...await cacheEnv(platform) } } : request;
    const imageReceipt = image && { reference: image.reference, identity: image.identity, platform: image.platform };
    job.update({ placement: hostname() });
    const { localNative, localWasm } = await import("./local.ts");
    const readOnly = [...gitMounts, ...(staged ? [{ host: staged.directory, guest: jobInputsAt }] : [])];
    let native: Awaited<ReturnType<typeof localNative>> | undefined;
    if (preset === "local") {
      try {
        native = await localNative(await requestFor(guestPlatform(hostArchitecture)), io,
          [...localMounts, ...readOnly.map(({ host, guest }) => ({ host, guest, readOnly: true }))], image);
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof Error && "stage" in error &&
          ["job", "work", "root", "network", "mount", "user", "cwd"].some(stage => stage === error.stage)) {
          job.update({ state: "refused" });
          throw error;
        }
        if ((error instanceof WorkDiskRefused || error instanceof WorkDiskUnsupported) && request.root === undefined && !image && !localMounts.length) {
          throw new Error(`${error.message} Pass --preset portable to run in the Wasm guest instead.`, { cause: error });
        }
        if (dispatched || !(error instanceof FabricUnavailableError) || error.capability !== "native-vm") throw error;
        if (request.root !== undefined) throw new Error(`--root needs the native-vm guest, which is unavailable here. ${error.reason}.`, { cause: error });
        if (image || localMounts.length && !(options.project && localMounts.length === 1)) throw new Error(`${image ? "--image" : "A live local directory mount"} needs the native-vm guest, which is unavailable here. ${error.reason}.`, { cause: error });
        report(`fabric: native-vm unavailable. ${error.reason}. Falling back to wasm (emulated).`);
      }
    }
    const result = native ?? await localWasm(await requestFor("linux/arm64"), io, options.project, readOnly);
    signal.throwIfAborted();
    const { observed, timings, backend } = result;
    const exitCode = result.exitCode ?? (result.signalNumber == null ? undefined : 128 + result.signalNumber);
    if (exitCode === undefined) throw new Error("The guest did not report an exit status.");
    if (native && !native.commandStarted) job.update({ state: "refused", problem: `The guest could not start ${request.command[0]}.` });
    else job.exited(exitCode);
    const receipt = parseReceipt({
      kind: "guest",
      ...(native && !native.commandStarted && exitCode === 127 && { commandNotFound: true }),
      job: job.id,
      provider: { id, name: hostname() },
      backend,
      ...(request.network && { network: request.network }),
      placement: { onlineCpus: observed.onlineCpus, cpuList: observed.online, memoryMiB: observed.linuxMemTotalMiB },
      timings,
      transfers: [],
      decided: { provider: "pinned", backend: preset === "portable" ? "pinned" : "provider-rule" },
      ...(native && "root" in native && { root: { ...native.root, ...(imageReceipt && { image: imageReceipt }) } }),
      ...(staged && { inputs: staged.inputs }),
    });
    if (!receipt.ok) throw new Error(`Invalid local guest receipt at ${receipt.error.path}. ${receipt.error.message}`);
    const detail = receipt.value;
    if (detail.kind !== "guest") throw new Error("Expected a local guest receipt.");
    recordReceipt(job, detail, native?.usage);
    reportReceipt?.(detail);
    if (native && !native.commandStarted && exitCode === 127) imageHint();
    return exitCode;
  } catch (error) {
    job.signal.throwIfAborted();
    error = stdioError.signal.reason ?? error;
    const timedOut = error instanceof Error && error.name === "TimeoutError";
    let problem = errorMessage(error);
    if (timedOut) {
      problem = requested.timeoutMs !== undefined
        ? `The command exceeded its ${durationText(requested.timeoutMs)} timeout. Pass --timeout to allow longer.`
        : "The local native guest reached its default 1h timeout. Pass --timeout 4h before the command to allow four hours.";
    } else if (error instanceof Error && "code" in error && error.code === "EREMOTE" && "stage" in error &&
      ["exec", "chdir", "user"].some(stage => stage === error.stage)) {
      job.update({ state: "refused" });
    }
    job.update({ problem, ...(timedOut && preset !== "fleet" && { state: "killed" }) });
    report(`fabric: ${problem}`);
    return error instanceof RootArchiveError || error instanceof UsageError ? 2 : 1;
  } }
}

function durationText(ms: number) {
  for (const [unit, size] of [["h", 3_600_000], ["m", 60_000], ["s", 1000]] as const) if (ms % size === 0) return `${ms / size}${unit}`;
  return `${ms}ms`;
}
