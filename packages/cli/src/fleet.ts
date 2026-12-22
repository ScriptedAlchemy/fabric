import { addAbortSignal } from "node:stream";
import type { SpanResult } from "@fabric/client/span";
import { spanExitCode } from "@fabric/contract/span";
import type { JobContext } from "./jobs.ts";
import { refusalSummary, summarizeSpan } from "./job-summary.ts";
import { projectExport } from "./project.ts";
import type { ProjectGitDirectory } from "./project-git.ts";
import { copiedCommand, copyArchiveAt, copyOutputsAt, gitTrust } from "./project-copy.ts";
import type { ProjectCopy } from "./project-copy.ts";
import type { StagedInputs } from "./job-inputs.ts";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { detectRdma, probeTransports, startRootRdma } from "@fabric/guest/rdma";
import { fabricHome } from "@fabric/provider/provider-identity";
import { defaultMemoryFloorMiB } from "@fabric/provider/host-memory";
import { parseArgs } from "node:util";
import { guestPlatform, imageByDigest, jobInputsAt, parseFleetJobJson } from "@fabric/contract";
import type { ContainerImageReceipt, GuestArchitecture, GuestImageFetch, GuestImageRoot, GuestJob, GuestNetwork, GuestRoot, JobEvent, JobRoot, Mount, ProviderId, ReadyProviderView } from "@fabric/contract";
import { declaredLinks, invalidateTransportSelection, selectTransports } from "@fabric/contract/transports";
import { membershipWire } from "@fabric/contract/membership";
import type { EnrolledProviderPool, MaxSpanResources, ScheduledJob } from "@fabric/client/provider-pool";
import { readLocalRoot, type CachedRoot } from "./root-architecture.ts";
import { enrolledPool } from "./enrollment.ts";
import { fleetAdmission } from "./fleet-admission.ts";
import type { GuestIo, GuestRequest } from "./local.ts";
import { recordReceipt, resolveGuestRequest, withImageDefaults } from "./run.ts";
import type { CacheEnvironment, RequestedGuest } from "./run.ts";
import { processMountRefusal } from "./mount-argument.ts";
import { duration, guestAdmissionMs, UsageError } from "./usage.ts";
import { matchesRequirements } from "./requirements.ts";
import type { Requirements } from "./requirements.ts";
import { assertMembersBoot, eligibleMembers, memberBootRefusal, spanMemberSize } from "./placement.ts";
import { providerName } from "./provider-names.ts";
import type { VitestRun } from "./vitest-run.ts";

const fleetGuest = (command: string, args: readonly string[]): GuestJob => ({ isolation: "guest", where: { kind: "any" }, command, args });

function jobsFromFile(text: string) {
  return text.split(/\r?\n/).flatMap((source, index) => {
    const line = source.trim();
    if (!line || line.startsWith("#")) return [];
    if (!line.startsWith("{")) return [fleetGuest("/bin/sh", ["-c", source])];
    let document: unknown;
    try { document = membershipWire.document(new TextEncoder().encode(line)); }
    catch { document = undefined; }
    if (document !== null && typeof document === "object" && "mounts" in document && Array.isArray(document.mounts) && document.mounts.length > 0 &&
      ("isolation" in document && document.isolation === "process" ||
        "where" in document && document.where !== null && typeof document.where === "object" && "kind" in document.where && document.where.kind === "workspace")) {
      throw new UsageError(`Batch line ${index + 1}: ${processMountRefusal}`);
    }
    const job = parseFleetJobJson(line);
    if (!job.ok) {
      const hint = document === undefined ? ' Lines starting with "{" are parsed as JSON jobs.' : "";
      throw new UsageError(`Batch line ${index + 1} ${job.error.path}. ${job.error.message}${hint}`);
    }
    if (job.value.root) throw new UsageError(`Batch line ${index + 1}: use fabric run --preset fleet --root to supply the archive.`);
    if ((job.value.memoryMiB ?? 64) < 64) throw new UsageError(`Batch line ${index + 1} needs at least 64 MiB of RAM.`);
    return [job.value];
  });
}

export function describe({ outcome }: ScheduledJob): string {
  switch (outcome.status) {
    case "done": return `exit ${outcome.exitCode}`;
    case "killed": return `killed ${outcome.signal}`;
    case "queued": return `queued · ${outcome.reason.map(item => `${item.name} (${item.state}): ${item.why}`).join(" · ")}`;
    case "lost":
    case "unknown": return `${outcome.status} · ${outcome.reason}`;
    case "refused": return outcome.reason.kind === "mount-denied"
      ? `refused · mount-denied · ${outcome.reason.why}`
      : outcome.reason.kind === "no-fit"
        ? `refused · ${outcome.reason.providers.map(item => `${item.name}: ${item.why}`).join(" · ")}`
        : `refused · ${outcome.reason.kind}`;
  }
}

export async function batchCommand(args: string[], signal: AbortSignal) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    deadline: { type: "string", default: "60s" }, json: { type: "boolean" },
  } });
  if (positionals.length !== 1 || !positionals[0]) throw new UsageError("Use fabric batch FILE [--deadline DURATION] [--json].");
  const deadlineMs = duration("deadline", values.deadline);
  const text = new TextDecoder("utf-8", { fatal: true }).decode(await readFile(positionals[0]));
  const jobs = jobsFromFile(text);
  if (!jobs.length) throw new UsageError("The batch file contains no jobs.");
  const pool = await enrolledPool();
  const started = performance.now();
  const results = await pool.schedule(jobs, { deadlineMs, signal });
  const elapsedMs = performance.now() - started;
  for (const job of results) {
    if (values.json) {
      process.stdout.write(`${JSON.stringify({ type: "job", ...job })}\n`);
    } else {
      const { outcome, provider, refusals } = job;
      const finished = outcome.status === "done" || outcome.status === "killed" ? outcome : undefined;
      const receipt = finished?.receipt;
      const digest = finished?.stdout.replace(/\r?\n$/, "").split(/\r?\n/).at(-1);
      const proof = digest && /^[a-f0-9]{64}$/.test(digest) ? ` · sha256 ${digest}` : "";
      const ranOn = provider ? ` · ${provider.name}${receipt ? ` · ${receipt.backend.kind}` : ""}` : "";
      process.stdout.write(`#${job.index + 1} ${describe(job)}${ranOn}${proof}${receipt ? ` · receipt ${JSON.stringify(receipt)}` : ""}\n`);
      if (finished) {
        for (const stream of ["stdout", "stderr"] as const) {
          const output = finished[stream];
          if (!output) continue;
          const prefix = `#${job.index + 1} ${finished.receipt.provider.name} ${stream} | `;
          for (const line of output.replace(/\r?\n$/, "").split(/\r?\n/)) process[stream].write(`${prefix}${line}\n`);
        }
        if (finished.truncated.stdout || finished.truncated.stderr) process.stdout.write("  The provider truncated the captured output.\n");
      }
      for (const refusal of refusals) process.stdout.write(`  ${refusal.name} (${refusal.state}): ${refusal.why}\n`);
    }
  }
  const queued = results.filter(job => job.outcome.status === "queued").map(job => job.index);
  const done = results.filter(job => job.outcome.status === "done" && job.outcome.exitCode === 0).length;
  const failed = results.length - done - queued.length;
  process.stdout.write(values.json
    ? `${JSON.stringify({ type: "summary", done, failed, queued, deadlineMs, elapsedMs })}\n`
    : `${done} done, ${failed} failed, ${queued.length} queued · ${(elapsedMs / 1000).toFixed(2)} s` +
      (queued.length ? ` · queue deadline ${values.deadline}, still queued ${queued.map(index => `#${index + 1}`).join(", ")}` : "") + "\n");
  return done === jobs.length ? 0 : 1;
}

type FleetRootTransfer = NonNullable<NonNullable<Parameters<EnrolledProviderPool["schedule"]>[1]>["onRootTransfer"]>;
interface FleetGuestOptions {
  signal: AbortSignal;
  project?: string;
  localExports?: ReadonlySet<Mount["export"]>;
  mounts?: readonly Mount[];
  deadlineMs?: number;
  deadlineAt?: number;
  provider?: ProviderId;
  providers?: ReadonlySet<ProviderId>;
  backend?: GuestJob["backend"];
  requiredArchitecture?: GuestArchitecture;
  onRootTransfer?: FleetRootTransfer;
  onImageFetch?: (fetched: GuestImageFetch & { provider: string }) => void;
  onRootStaging?: (provider: string) => void;
  onEvent?: (event: JobEvent) => void | Promise<void>;
  onStdin?: GuestIo["onStdin"];
  span?: import("@fabric/contract/span").SpanJob;
  maxSpanResources?: MaxSpanResources;
}

type FleetGuestRequest = Omit<GuestRequest, "root"> & {
  readonly workspaceEdits?: GuestJob["workspaceEdits"];
  readonly workspaceChanges?: readonly string[];
  readonly workspaceOverlay?: GuestJob["workspaceOverlay"];
  readonly standing?: GuestJob["standing"];
  readonly provider?: ProviderId;
  readonly mounts?: readonly Mount[];
};

/** A root for fleet guests: an uncompressed tar, what it holds when known, and the instruction set its programs need. */
export interface FleetRoot {
  readonly archive: string;
  readonly root?: GuestRoot;
  readonly architecture?: GuestArchitecture;
  /** Keeps `archive` until the fleet has closed. */
  readonly lease?: AsyncDisposable;
}

const runsNative = (view: ReadyProviderView) => view.capabilities.backends.some(backend => backend.kind === "native-vm");

function directNetworkingConsent(view: ReadyProviderView) {
  return view.capabilities.directNetworking === true;
}

export function assertDirectNetworkingConsent(selected: readonly ReadyProviderView[], subject: string) {
  const denied = selected.filter(view => !directNetworkingConsent(view));
  if (!denied.length) return;
  const details = denied.map(view => `${view.capabilities.name} does not advertise direct networking`).join("; ");
  throw new UsageError(`Direct networking needs provider approval for ${subject}. ${details}. Start that provider with --allow-guest-network or choose an approved provider.`);
}

export function selectDirectNetworkingProviders(views: readonly ReadyProviderView[], network: GuestNetwork | undefined, explicit: boolean,
  subject: string, nativeOnly: boolean): ReadyProviderView[] {
  if (network !== "direct") return [...views];
  if (explicit) assertDirectNetworkingConsent(views, subject);
  const consenting = views.filter(directNetworkingConsent);
  if (!consenting.length) {
    throw new UsageError("No ready provider advertises direct networking. Start a provider with --allow-guest-network or omit --network direct.");
  }
  if (!nativeOnly) return consenting;
  const blocked = consenting.find(view => view.capabilities.nativeNetworkRefusal);
  if (blocked && explicit) throw new UsageError(`${blocked.capabilities.name}: ${blocked.capabilities.nativeNetworkRefusal}`);
  const supported = consenting.filter(view => !view.capabilities.nativeNetworkRefusal);
  if (!supported.length) throw new UsageError("No ready native provider supports direct networking.");
  return supported;
}

/** The ready providers that run native VM guests. */
async function readyNativeProviders(pool: EnrolledProviderPool) {
  await pool.registry.refresh();
  return pool.registry.list().filter((view): view is ReadyProviderView => view.state === "ready" && runsNative(view));
}

/**
 * The instruction set a root runs on: the explicit one, or the one every eligible provider runs. A root's programs
 * run only on their own instruction set, so a choice between several is refused before anything is exported.
 */
export function rootArchitecture(eligible: readonly ReadyProviderView[], explicit: GuestArchitecture | undefined, subject: string) {
  const byArchitecture = Map.groupBy(eligible, view => view.capabilities.architecture);
  if (explicit) {
    if (!byArchitecture.has(explicit)) {
      throw new UsageError(`No ready provider runs ${guestPlatform(explicit)} native VM guests for ${subject}.${describeArchitectures(byArchitecture)}`);
    }
    return explicit;
  }
  const [only, ...others] = byArchitecture.keys();
  if (!only) throw new UsageError(`No ready provider runs native VM guests, which ${subject} needs.`);
  if (others.length) {
    throw new UsageError(`Choose a platform for ${subject} with --platform.${describeArchitectures(byArchitecture)}`);
  }
  return only;
}

function describeArchitectures(byArchitecture: Map<GuestArchitecture, readonly ReadyProviderView[]>) {
  if (!byArchitecture.size) return "";
  return ` Ready native VM providers run ${[...byArchitecture].sort(([a], [b]) => a.localeCompare(b))
    .map(([architecture, views]) => `${guestPlatform(architecture)} on ${views.map(view => view.capabilities.name).join(", ")}`).join("; ")}.`;
}

export function remainingAdmissionMs(deadlineAt: number) {
  const remaining = Math.floor(deadlineAt - performance.now());
  if (remaining < 1) throw new Error("Admission deadline elapsed before guest submission.");
  return remaining;
}

/**
 * Open this machine's enrolled fleet. With `roots`, the fleet is ready to send a root, which `attach` then supplies
 * once. assetBase locates the RoCEv2 root helper. The CLI's own build is loaded only when a root needs it and none is given.
 */
export async function openFleet({ home, signal, assetBase, roots: withRoots, rootDeadline }: { home?: string; signal: AbortSignal; assetBase?: URL; roots: boolean; rootDeadline?: number }) {
  const helper = withRoots ? (await detectRdma(assetBase ?? (await import("./build-dir.ts")).nativeAssetBase, signal)).helper : undefined;
  const probe = probeTransports(helper, defaultMemoryFloorMiB());
  const pool = await enrolledPool(home, helper && probe);
  const fleetHome = home ?? fabricHome();
  // What `attach` leases lives until every scheduled job has settled and the fleet closes.
  const roots = new AsyncDisposableStack();
  let archive: string | undefined;
  let root: JobRoot | undefined;
  let architecture: GuestArchitecture | undefined;
  let cached: CachedRoot | undefined;
  async function attach(source: FleetRoot) {
    if (!withRoots) throw new Error("This fleet was opened without roots.");
    if (root !== undefined) throw new Error("The fleet already has a root.");
    if (source.lease) roots.use(source.lease);
    const deadline = rootDeadline ?? performance.now() + guestAdmissionMs(true);
    if (helper) cached = roots.use(await readLocalRoot(source.archive, deadline, signal, { cacheDir: join(fleetHome, "roots") }));
    root = source.root ?? cached?.root ?? await readLocalRoot(source.archive, deadline, signal, join(fleetHome, "root-digests"));
    architecture = source.architecture;
    archive = source.archive;
  }
  /** Name an image that each provider fetches itself. */
  function attachNamed(image: GuestImageRoot, platform: GuestArchitecture) {
    if (!withRoots) throw new Error("This fleet was opened without roots.");
    if (root !== undefined) throw new Error("The fleet already has a root.");
    root = image;
    architecture = platform;
  }
  const local = declaredLinks(pool.self);
  const rootRdma: NonNullable<Parameters<EnrolledProviderPool["schedule"]>[1]>["rootRdma"] =
    !helper ? undefined : async (offer, root, target, signal) => {
      const { candidates } = await selectTransports(local, target, { kind: "rocev2", probe });
      signal.throwIfAborted();
      const image = cached?.builder === offer.builder ? cached : undefined;
      return candidates.flatMap(candidate => {
        if (candidate.kind !== "rocev2") return [];
        const link = { sender: candidate.local, receiver: candidate.remote };
        return [{
          request: { links: [link], ...(image && { builder: image.builder }) },
          failed: () => invalidateTransportSelection(local, target, "rocev2"),
          async send(ports: readonly number[], secret: string, signal: AbortSignal) {
            const child = startRootRdma(helper.path, ["send", image?.image ?? archive!, String(image ? root.imageBytes : root.archiveBytes),
              root.sha256, String(defaultMemoryFloorMiB()), link.sender, link.receiver, String(ports[0])], secret, signal);
            try {
              const line = await child.lines.next();
              const result = await child.completion;
              signal.throwIfAborted();
              const ns = /^OK ([0-9]+)$/.exec(line.value ?? "")?.[1];
              return result.code === 0 && ns ? { transferMs: Number(ns) / 1e6 }
                : { reason: result.reason || "The RDMA sender did not verify the transfer", ...(result.code === 75 && { notDispatched: true as const }) };
            } finally {
              child.stop();
              await child.completion;
            }
          },
        }];
      });
    };
  const pending = new Set<Promise<unknown>>();
  let closing = false;
  async function scheduleMany(requests: readonly FleetGuestRequest[],
    { signal, project, localExports, mounts, deadlineMs = guestAdmissionMs(withRoots), deadlineAt = performance.now() + deadlineMs, provider, providers, backend, requiredArchitecture, onRootTransfer, onImageFetch, onRootStaging, onEvent, onStdin, onSettled, span, maxSpanResources }:
    Omit<FleetGuestOptions, "onEvent" | "onStdin"> & Pick<NonNullable<Parameters<EnrolledProviderPool["schedule"]>[1]>, "providers" | "onEvent" | "onStdin" | "onSettled">) {
    if (closing) throw new Error("The prepared fleet is closed");
    if (withRoots && root === undefined) throw new Error("The fleet has no root yet.");
    const guestArch = architecture ?? requiredArchitecture;
    const guests = requests.map(({ command, size, cwd, env, user, timeoutMs, workspaceChanges, workspaceEdits, workspaceOverlay, standing, provider: target = provider, mounts: mounted = mounts, network }): GuestJob => ({
      ...fleetGuest(command[0], command.slice(1)), ...size, ...(root && { root }), ...(guestArch && { architecture: guestArch }),
      ...(network !== undefined && { network }),
      ...(cwd !== undefined && { cwd }), ...(env !== undefined && { env }), ...(user !== undefined && { user }), ...(timeoutMs !== undefined && { timeoutMs }),
      ...(target && { where: { kind: "provider", id: target } }), ...(backend && { backend }),
      ...(mounted?.length && { mounts: mounted }), ...(workspaceEdits && { workspaceEdits }), ...(workspaceChanges && { workspaceChanges }),
      ...(workspaceOverlay && { workspaceOverlay }), ...(standing && { standing }),
    }));
    const path = archive;
    const scheduled = (async () => {
      await using admission = project === undefined ? undefined : await fleetAdmission(fleetHome, project);
      signal.throwIfAborted();
      return await pool.schedule(guests, { signal, deadlineMs: remainingAdmissionMs(deadlineAt), ...(localExports && { localExports }), ...(span && { span }), ...(admission && { admission }),
        ...(maxSpanResources && { maxSpanResources }),
        ...(provider ? { providers: new Set([provider]) } : providers ? { providers } : {}),
        ...(path !== undefined && { rootArchive: () => createReadStream(path, { highWaterMark: 1024 * 1024, signal }) }),
        ...(rootRdma && { rootRdma, ...(cached && { rootBuilder: cached.builder }) }),
        ...(onRootTransfer && { onRootTransfer }), ...(onImageFetch && { onImageFetch }), ...(onRootStaging && { onRootStaging }),
        ...(onEvent && { onEvent }), ...(onStdin && { onStdin }), ...(onSettled && { onSettled }),
      });
    })();
    pending.add(scheduled);
    try { return await scheduled; }
    finally { pending.delete(scheduled); }
  }
  let closed: Promise<void> | undefined;
  return { pool, home: fleetHome, get root() { return root; }, get architecture() { return architecture; }, attach, attachNamed, scheduleMany,
    [Symbol.asyncDispose]() {
      closing = true;
      return closed ??= Promise.allSettled([...pending]).then(() => roots.disposeAsync());
    }, async schedule(request: FleetGuestRequest,
    { onEvent, onStdin, ...options }: FleetGuestOptions) {
    const [job] = await scheduleMany([request], { ...options,
      ...(onEvent && { onEvent: (_index, event) => onEvent(event) }),
      ...(onStdin && { onStdin: (_index, writer) => onStdin(writer) }),
    });
    if (!job) throw new Error("The scheduler returned no outcome.");
    return job;
  } };
}

export type Fleet = Awaited<ReturnType<typeof openFleet>>;

/** Choose the platform before pulling the image or exporting files. The fleet retains the archive. */
export async function attachImage(fleet: Fleet, requested: RequestedGuest, reference: string, explicit: GuestArchitecture | undefined,
  signal: AbortSignal, among?: readonly ReadyProviderView[], workspace?: string, incremental = false) {
  const eligible = among ? among.filter(runsNative) : await readyNativeProviders(fleet.pool);
  const architecture = rootArchitecture(eligible, explicit, `image ${reference}`);
  const named = workspace === undefined ? imageByDigest(reference) : undefined;
  if (named) {
    const { describeRegistryImage } = await import("./container-image.ts");
    const described = await describeRegistryImage(named, reference, architecture, signal, fleet.home);
    const user = requested.user ?? described.user;
    if (user && /:.*\D/.test(user)) throw new UsageError(`Image ${reference} runs as ${user}. Pass --user with a numeric group, such as --user 1000:1000.`);
    const request = withImageDefaults(requested, described);
    // The guest can tell which image it runs, for example to key what a project's setup adds to it.
    request.env = { ...request.env, FABRIC_IMAGE: described.identity };
    if (user !== undefined) request.user = user;
    fleet.attachNamed(named, architecture);
    return { request, image: { reference, identity: described.identity, platform: described.platform }, snapshot: undefined };
  }
  const { request, image, container } = await resolveGuestRequest(requested, { reference, platform: guestPlatform(architecture) }, signal);
  const snapshot = workspace === undefined ? undefined :
    await (await import("./group-root.ts")).prepareGroupRoot({ ...image!, user: request.user }, workspace, signal, fleet.home, incremental);
  const prepared = snapshot?.prepared ?? await container!.prepareImageArchive(image!, signal, fleet.home);
  try {
    await fleet.attach({ archive: prepared.archive, root: prepared.root, architecture, lease: prepared });
  } catch (error) {
    await prepared[Symbol.asyncDispose]();
    throw error;
  }
  const { reference: name, identity, platform } = image!;
  const receipt: ContainerImageReceipt = { reference: name, identity, platform };
  return { request, image: receipt, snapshot };
}

export async function prepareFleetGuest(fleet: Fleet, requested: RequestedGuest, reference: string | undefined,
  architecture: GuestArchitecture | undefined, signal: AbortSignal, selected?: readonly ReadyProviderView[]) {
  if (reference !== undefined) return attachImage(fleet, requested, reference, architecture, signal, selected);
  const { request } = await resolveGuestRequest(requested, undefined, signal);
  if (request.root !== undefined) await fleet.attach({ archive: request.root, ...(architecture && { architecture }) });
  return { request, image: undefined };
}

export function spanGuest(request: GuestRequest, selected: readonly ReadyProviderView[], rooted = !!request.root) {
  // A busy member can become available. A request above its per-guest limit can never start.
  const { cpus, memoryMiB: requestedMemory } = request.size;
  for (const { capabilities: { name, limits } } of selected) {
    if (cpus !== undefined && cpus > limits.cores) {
      throw new UsageError(`Span requested ${cpus} vCPUs per guest. Provider ${name} allows at most ${limits.cores}.`);
    }
    if (requestedMemory !== undefined && requestedMemory > limits.maxGuestMemoryMiB) {
      throw new UsageError(`Span requested ${requestedMemory} MiB per guest. Provider ${name} allows at most ${limits.maxGuestMemoryMiB} MiB.`);
    }
  }
  // An omitted root size uses the provider default.
  if (rooted) return request;
  return { ...request, size: spanMemberSize(request.size, selected, false) };
}

export function spanFailure({ exit, records }: Pick<SpanResult, "exit" | "records">) {
  if (!("error" in exit)) return;
  if (exit.neverStarted || !records.length) return { state: "refused", problem: exit.error };
  return { state: "unknown", problem: `${exit.error} Check for side effects before retrying.` };
}

export function recordSpanResult(tracking: Pick<JobContext, "update" | "exited">, result: SpanResult, origin: ProviderId) {
  const receipt = { kind: "span", members: result.members, exit: result.exit };
  const failure = spanFailure(result);
  const status = spanExitCode(result.exit);
  if (!failure) tracking.exited(status);
  const summary = summarizeSpan(result, origin);
  tracking.update({ receipt, ...summary, ...failure });
  return { receipt, failure, status, distribution: summary.distribution };
}

export function distributedMembers(ready: readonly ReadyProviderView[], size: GuestRequest["size"],
  backend: GuestJob["backend"], root?: JobRoot, flag = "--distributed", needsRoot = !!root, network?: GuestNetwork) {
  const eligible = eligibleMembers(ready, size, backend, root, needsRoot, network);
  if (eligible.length >= 2) return eligible;
  const excluded = ready.filter(view => !eligible.includes(view));
  // A member that can never boot the guest also says why, so the caller does not wait for capacity.
  const never = excluded.flatMap(view => memberBootRefusal(view, size, backend, network) ?? []);
  throw new UsageError(`${flag} needs two ready${flag === "--span" ? " native" : ""} providers with room for this guest. ${eligible.length} of ${ready.length} qualify` +
    `${excluded.length ? `; ${excluded.map(view => view.capabilities.name).join(", ")} cannot admit it now` : ""}.${never.map(why => " " + why).join("")} Check fabric status.`);
}

export function spanMissingCommand(program: string) {
  const message = Buffer.from(`fabric-span: ${program}: no such file or directory\n`);
  let matched = 0;
  return {
    observe(bytes: Uint8Array) {
      if (matched < 0) return;
      matched = message.subarray(matched, matched + bytes.length).equals(bytes) ? matched + bytes.length : -1;
    },
    complete: () => matched === message.length,
  };
}

export async function runFleet(requested: RequestedGuest, reference: string | undefined, architecture: GuestArchitecture | undefined,
  { signal, stdout, stderr, report, receipt: reportReceipt, onStdin, onDispatch, onMissingCommand }: GuestIo, { home, mounts, deadlineMs, rootDeadline, project, projectGit = [], target, distributed, members, workspaceOverlay, publicationId, needs, cacheEnv, stdin, job: tracking, vitest, copy, inputs }: {
    home?: string; mounts: readonly Mount[]; deadlineMs: number; rootDeadline?: number; project: string | undefined; projectGit?: readonly ProjectGitDirectory[]; target: string | undefined;
    distributed: boolean; members?: readonly string[]; workspaceOverlay?: true; publicationId?: string; needs?: Requirements; cacheEnv?: CacheEnvironment;
    stdin: boolean; job: Pick<JobContext, "id" | "update" | "exited">; vitest?: VitestRun;
    /** The project copy being staged. The guest unpacks it onto its own disk instead of mounting the project. */
    copy?: Promise<ProjectCopy>;
    /** Named inputs already staged. The guest reads them from a read-only export of the staging directory. */
    inputs?: StagedInputs;
  }) {
  const network = requested.network;
  const roots = reference !== undefined || requested.root !== undefined;
  const deadlineAt = rootDeadline ?? performance.now() + deadlineMs;
  await using fleet = await openFleet({ signal, roots, ...(home && { home }), rootDeadline: deadlineAt });
  const span = target || distributed || project || inputs || network === "direct" || needs ? await import("./span.ts") : undefined;
  let selected = await span?.selectSpanProviders(fleet, target ? [target] : members, needs?.architecture ? undefined : architecture, signal);
  let allowedProviders: ReadonlySet<ProviderId> | undefined;
  if (needs) {
    selected = selected!.filter(view => matchesRequirements(needs, view.capabilities));
    if (!selected.length) throw new UsageError(`No ready guest provider matches ${needs.terms.join(", ")}. Check fabric status.`);
    allowedProviders = new Set(selected.map(view => view.capabilities.id));
  }
  const spanBackend = roots || vitest ? "native-vm" : needs?.backend;
  const spanFlag = vitest ? "--span" : "--distributed";
  if (network === "direct") {
    const explicit = !!(target || members);
    selected = selectDirectNetworkingProviders(selected ?? [], network, explicit,
      target ? `provider ${target}` : "the selected Span members", spanBackend === "native-vm" || !!workspaceOverlay);
    allowedProviders = new Set(selected.map(view => view.capabilities.id));
  }
  if (distributed && !members) {
    selected = distributedMembers(selected!, requested.size, spanBackend, undefined, spanFlag, roots, network);
  } else if (distributed && selected!.length < 2) {
    throw new UsageError("--distributed needs two ready providers. Check fabric status.");
  } else if (distributed) {
    assertMembersBoot(selected!, requested.size, spanBackend, network, roots);
  }
  if (copy && (distributed || vitest || workspaceOverlay || !project)) throw new Error("A project copy runs in one guest.");
  if (inputs && (distributed || vitest)) throw new Error("Named inputs reach one guest.");
  if (workspaceOverlay) {
    if (distributed || !project || mounts.length) throw new UsageError("A private check needs one project and one native guest.");
    selected = selected!.filter(runsNative);
    if (!selected.length) throw new UsageError("A private check needs a native VM provider. Check fabric status or pass --on PROVIDER.");
    allowedProviders = new Set(selected.map(view => view.capabilities.id));
  }
  const pinned = target ? selected![0]!.capabilities.id : undefined;
  if (pinned) tracking.update({ placement: providerName(selected!, pinned) });
  if (roots) report(`fabric: Preparing guest root · ${network ?? "isolated"} network · ${deadlineMs / 1000}s admission deadline including root staging.`);
  const { request, image } = await prepareFleetGuest(fleet, requested, reference, architecture, signal, selected);
  remainingAdmissionMs(deadlineAt);
  if (distributed && !members && fleet.root) {
    selected = distributedMembers(selected!, request.size, spanBackend, fleet.root, spanFlag, undefined, network);
  }
  if (cacheEnv) {
    const arch = architecture ?? needs?.architecture;
    const armOnly = distributed || needs?.backend === "wasm" || selected?.every(view => view.capabilities.architecture === "arm64");
    const platform = image?.platform ?? (arch ? guestPlatform(arch) : armOnly ? "linux/arm64" : undefined);
    if (platform) request.env = { ...request.env, ...await cacheEnv(platform) };
  }
  const staged = await copy;
  if (staged) {
    report(`fabric: copied ${staged.input.files} files, ${staged.input.bytes} bytes in ${staged.stagedMs} ms, sha256 ${staged.input.digest}`);
    request.command = copiedCommand(request.command, request.cwd ?? "/workspace");
    request.cwd = "/";
    if (staged.gitDirectory) request.env = gitTrust(request.env);
  }
  await using publications = new AsyncDisposableStack();
  const recipients = project || inputs ? selected!.map(view => view.capabilities.id) : [];
  const exportName = "project-" + tracking.id;
  const share = async (directory: string, name: string, id: string | undefined, mode: Mount["mode"], at: Mount["at"]) =>
    publications.use(await projectExport(fleet.home, { directory, providers: recipients, name, publicationId: id, mode, at, signal })).mount;
  const publication = project ? await share(staged?.archiveDirectory ?? project, exportName, staged?.publications.archive ?? publicationId,
    staged || workspaceOverlay || vitest ? "ro" : "rw", staged ? copyArchiveAt : "/workspace") : undefined;
  const published = publication ? [publication] : [];
  if (staged?.gitDirectory) published.push(await share(staged.gitDirectory, exportName + "-git", staged.publications.git, "ro", "/workspace/.git"));
  if (staged?.outputs.length) published.push(await share(staged.outputsDirectory, exportName + "-out", staged.publications.outputs, "rw", copyOutputsAt));
  // A linked worktree's Git directories go read-only to the same providers, at the paths its .git file names.
  for (const [index, { host, guest }] of (publication ? projectGit : []).entries()) {
    published.push(await share(host, `${exportName}-git${index}`, undefined, "ro", guest));
  }
  if (inputs) published.push(await share(inputs.directory, inputs.export.name, inputs.export.publication, "ro", jobInputsAt));
  if (published.length) {
    mounts = [...mounts, ...published];
    allowedProviders = new Set(recipients);
  }
  if (distributed && span && selected) {
    span.spanRootFits(selected, fleet.architecture);
    const providers = selected.map(({ capabilities: { name, id } }) => ({ name, id }));
    const backend = spanBackend;
    const binaries = await span.prepareSpanMembers(selected, backend);
    const guest = spanGuest(request, selected, !!fleet.root);
    tracking.update({ placement: providers.map(provider => provider.name).join(", ") });
    let started = false;
    const missing = requested.root && !vitest && onMissingCommand ? spanMissingCommand(request.command[0]) : undefined;
    const result = await span.runFleetSpan(fleet, binaries, providers, providers[0]!.id, guest,
      { home: fleet.home, mounts, deadlineAt, backend, ...(vitest && { vitest }) }, {
        signal, ...(stdin && { input: stop => addAbortSignal(stop, process.stdin) }),
        onDispatch: () => {
          if (started) return;
          tracking.update({ providers: providers.map(provider => provider.id) });
          started = true;
          onDispatch?.();
        },
        output: (fd, bytes) => {
          if (fd === 1) return stdout(bytes);
          missing?.observe(bytes);
          return stderr(bytes);
        },
        diagnostic: async (provider, bytes) => { await stderr(Buffer.concat([Buffer.from(`[${provider.name}] `), bytes])); },
      });
    const { receipt, failure, status } = recordSpanResult(tracking, result, providers[0]!.id);
    if (failure) report(`fabric: ${failure.problem}`);
    if (result.cleanup) report(`fabric: warning: ${result.cleanup}`);
    reportReceipt?.(receipt);
    if (status === 127 && missing?.complete()) onMissingCommand?.();
    return status;
  }
  // Output is written as it arrives and in full. The outcome's own copy is capped, so it is printed only when nothing was streamed.
  let streamed = false;
  const job = await fleet.schedule(workspaceOverlay ? { ...request, workspaceOverlay } : request, { signal, mounts, deadlineAt, onStdin,
    ...(publication && { project: project! }), ...(published.length && { localExports: new Set(published.map(mount => mount.export)) }),
    ...(needs?.backend && { backend: needs.backend }), ...(needs?.architecture && { requiredArchitecture: needs.architecture }),
    ...(workspaceOverlay && { backend: "native-vm" }),
    ...(pinned && { provider: pinned }), ...(allowedProviders && { providers: allowedProviders }),
    onRootTransfer: ({ provider, bytes, transferMs, buildMs, protocol, kind }) => {
    const received = `fabric: ${provider} received ${bytes} root ${kind} bytes in ${Number(transferMs.toFixed(3))} ms${protocol === "rdma" ? " over RoCEv2" : ""}`;
    report(received + (kind === "archive" ? ` and built the root image in ${buildMs} ms.` : "."));
  }, onImageFetch: ({ provider, from, bytes, transferMs, buildMs }) => {
    const built = buildMs ? ` and built the root image in ${buildMs} ms` : "";
    report(from === "machine" ? `fabric: ${provider} found the image on its machine${built}. Nothing was downloaded.`
      : `fabric: ${provider} ${from === "peer" ? "copied" : "fetched"} ${bytes} image bytes from ${from === "peer" ? "providers on its network" : "the registry"} in ${transferMs} ms${built}.`);
  }, onEvent: event => {
    if (event.type === "accepted") {
      tracking.update({ placement: providerName(fleet.pool.registry.list(), event.provider), providers: [event.provider], state: "admitted" });
    }
    if (event.type === "booted") tracking.update({ state: "running" });
    if (event.type !== "output") return;
    streamed = true;
    return (event.stream === "stdout" ? stdout : stderr)(event.data);
  } });
  const { outcome } = job;
  if (outcome.status === "done") tracking.exited(outcome.exitCode);
  const problem = outcome.status === "unknown" || outcome.status === "lost"
    ? `${describe(job)}${job.provider ? ` · ${job.provider.name}` : ""}. Check for side effects before retrying.` : describe(job);
  const refusals = refusalSummary(outcome.status === "queued" ? [...job.refusals, ...outcome.reason] : job.refusals);
  tracking.update({
    ...(refusals.length && { refusals }),
    ...(job.provider && { placement: job.provider.name, providers: [job.provider.id] }),
    ...(outcome.status !== "done" ? { state: outcome.status, problem } : published.length && { state: "finishing" }),
  });
  if (outcome.status === "done" || outcome.status === "killed") {
    if (!streamed) {
      await stdout(Buffer.from(outcome.stdout));
      await stderr(Buffer.from(outcome.stderr));
    }
    const { receipt } = outcome;
    const rooted = image && receipt.kind === "guest" && receipt.root
      ? { ...receipt, root: { ...receipt.root, image } }
      : receipt;
    // The submitter staged and hashed the inputs. The provider served them on demand without reading them whole.
    const detail = inputs && rooted.kind === "guest" ? { ...rooted, inputs: inputs.inputs } : rooted;
    recordReceipt(tracking, detail);
    reportReceipt?.(detail);
    if (outcome.status === "done" && outcome.exitCode === 127 && detail.kind === "guest" && detail.commandNotFound) onMissingCommand?.();
    if (!streamed && (outcome.truncated.stdout || outcome.truncated.stderr)) {
      tracking.update({ truncated: outcome.truncated });
      report("fabric: The provider truncated the captured output.");
    }
  }
  if (outcome.status !== "done") report(`fabric: ${problem}`);
  if (outcome.status === "queued") report(`fabric: No provider admitted the job within the ${deadlineMs / 1000} s queue deadline. Pass --deadline to wait longer.`);
  for (const refusal of job.refusals) report(`fabric: earlier placement · ${refusal.name} (${refusal.state}): ${refusal.why}`);
  return outcome.status === "done" ? outcome.exitCode : 1;
}
