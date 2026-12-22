import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { constants } from "node:os";
import { basename, join } from "node:path";
import { addAbortSignal } from "node:stream";
import type { Writable } from "node:stream";
import { parseArgs } from "node:util";
import { startSpan } from "@fabric/client/span";
import type { Span, SpanCommand, SpanOptions, SpanProvider, SpanReport, SpanResult, SpanRunIo } from "@fabric/client/span";
import { guestPlatform } from "@fabric/contract";
import type { GuestArchitecture, GuestJob, GuestNetwork, Mount, ProviderId, ReadyProviderView } from "@fabric/contract";
import { maxGrantTtlMs, nativeVmMinimumMiB } from "@fabric/contract/membership";
import { fabricHome } from "@fabric/provider/provider-identity";
import { errorMessage } from "@fabric/contract/wire";
import { describe, openFleet, prepareFleetGuest, remainingAdmissionMs, recordSpanResult, selectDirectNetworkingProviders, spanGuest } from "./fleet.ts";
import type { Fleet } from "./fleet.ts";
import { assertMembersBoot, eligibleMembers, guestCpuLimit, memberBootRefusal, runsNativeSpan, spanArchitecture } from "./placement.ts";
import type { GuestRequest, GuestSize } from "./local.ts";
import { runVitest, type VitestRun } from "./vitest-run.ts";
import { guestOptions, parseGuestArguments, parseGuestSize, runReporter } from "./run.ts";
import { publishExport } from "./share.ts";
import { publishSpanSeed } from "./span-seed.ts";
import { createSpanScratch, releaseSpanScratch } from "./span-scratch.ts";
import type { SpanScratchOwner } from "./span-scratch.ts";
import { parseNetworkOption, recordDescriptor, reportDescriptor, UsageError } from "./usage.ts";
import { namedReadyProvider } from "./provider-names.ts";

type Backend = NonNullable<GuestJob["backend"]>;

const basePath = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
// Every member mounts the span's shared directory here, and the agent binds its tmp, var-tmp and home over /tmp,
// /var/tmp and the user's home directory.
const sharedDir = "/run/fabric-span/shared";
const localScratch = "/span-local";

function usesLocalScratch(path: string) {
  return path === localScratch || path.startsWith(`${localScratch}/`);
}

// The agent is written while the root is still writable, at a path no user program is pointed at. It then makes the
// root read-only before it starts anything.
const bootstrap = (privateDisk: boolean) => `saved_path=$PATH
PATH=${basePath}
bytes=$1
test "$bytes" -gt 0 || exit 1
mkdir -p /run/fabric-span
agent=/run/fabric-span/agent
head -c "$bytes" > "$agent"
test "$(wc -c < "$agent")" -eq "$bytes"
chmod 755 "$agent"
export PATH="$saved_path"
unset PWD OLDPWD SHLVL _
exec "$agent" member --name "$2" ${privateDisk ? "--work-disk" : `--shared ${sharedDir} \${4:+--work-disk}`} \${3:+--user "$3"}`;

export function spanBackend(value: string | undefined): Backend | undefined {
  if (value === "wasm" || value === "native-vm" || value === undefined) return value;
  throw new UsageError("--backend must be wasm or native-vm.");
}

/**
 * The span's member providers: the named ones, or every ready one. A root runs on one instruction set, so without
 * names only providers of `architecture` are taken when it is given.
 */
export async function selectSpanProviders({ pool }: Pick<Fleet, "pool">, names: readonly string[] = [], architecture?: GuestArchitecture, signal?: AbortSignal) {
  const probe = async () => {
    signal?.throwIfAborted();
    await pool.registry.refresh();
    signal?.throwIfAborted();
    return pool.registry.list().filter((view): view is ReadyProviderView => view.state === "ready" &&
      (names.length > 0 || view.capabilities.backends.length > 0 && (!architecture || view.capabilities.architecture === architecture)));
  };
  let ready = await probe();
  const matchesName = (name: string) => (view: ReadyProviderView) =>
    view.capabilities.name === name || view.capabilities.id === name;
  if (pool.registry.discoveryTimedOut && (!ready.length || names.some(name => !ready.some(matchesName(name))))) {
    ready = await probe();
  }
  const matching = (name: string) => namedReadyProvider(pool.registry.list(), name);
  // Probe order varies. Keep the default origin stable even when names collide.
  const ordered = ({ capabilities: a }: ReadyProviderView, { capabilities: b }: ReadyProviderView) => {
    if (a.name !== b.name) return a.name < b.name ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  };
  const selected = names.length ? names.map(matching) : ready.toSorted(ordered);
  if (!selected.length) {
    const reasons = pool.registry.list().flatMap(view => view.state === "unreachable" ? [view.name + ": " + view.why] : []);
    throw new Error(["No Fabric providers are ready.", ...reasons.slice(0, 3)].join(" "));
  }
  if (new Set(selected.map(view => view.capabilities.id)).size !== selected.length) throw new UsageError("Select each span provider once.");
  return selected;
}

/** Every member boots the same root, so each must run the instruction set its programs need. */
export function spanRootFits(selected: readonly ReadyProviderView[], architecture: GuestArchitecture | undefined) {
  if (!architecture) return;
  const other = selected.find(view => view.capabilities.architecture !== architecture);
  if (other) {
    throw new UsageError(`Provider ${other.capabilities.name} runs ${guestPlatform(other.capabilities.architecture)} guests and the span's root is ` +
      `${guestPlatform(architecture)}. Select providers of one platform with --provider.`);
  }
}

async function readAgent(architecture: GuestArchitecture) {
  // Loaded on first use, so a program that supplies its own agent never locates a build directory.
  const { buildDir } = await import("./build-dir.ts");
  const path = join(buildDir, "span", `linux-${architecture}`, "fabric-span");
  return readFile(path).catch(error => {
    throw new Error(`Could not load the span agent at ${path}. Run npm run build:native.`, { cause: error });
  });
}

export async function prepareSpanMembers(selected: readonly ReadyProviderView[], backend: Backend | undefined,
  architecture = spanArchitecture([], undefined), loadAgent: (architecture: GuestArchitecture) => Promise<Uint8Array> = readAgent) {
  const wasmOnly = new Set<ProviderId>();
  for (const { capabilities } of selected) {
    const { id, name, backends } = capabilities;
    if (!backends.length) throw new UsageError(`Provider ${name} does not offer any guest backends. Check fabric status.`);
    if (backend && !backends.some(offer => offer.kind === backend)) throw new UsageError(`Provider ${name} does not offer ${backend} guests.`);
    if (!runsNativeSpan(capabilities, architecture)) {
      if (backend === "native-vm") throw new UsageError(`This Span runs ${guestPlatform(architecture)} guests. Provider ${name} runs ${guestPlatform(capabilities.architecture)}.`);
      wasmOnly.add(id);
    }
  }
  return { agent: await loadAgent(architecture), wasmOnly, architecture };
}

interface SpanMembers { readonly agent: Uint8Array; readonly wasmOnly: ReadonlySet<ProviderId>; readonly architecture?: GuestArchitecture }

type MemberSizes = ReadonlyMap<ProviderId, Required<GuestSize>>;

function maxSpanMemberSizes(selected: readonly ReadyProviderView[], network: GuestNetwork | undefined, architecture: GuestArchitecture | undefined): MemberSizes {
  const sizes = new Map<ProviderId, Required<GuestSize>>();
  for (const view of selected) {
    const { capabilities: { id, name, limits }, offer } = view;
    if (!offer.freeSlots) throw new UsageError(`Provider ${name} has no free guest slot for --max-resources.`);
    const cpus = Math.min(offer.freeCores, limits.cores, guestCpuLimit(view.capabilities.architecture));
    const memoryMiB = Math.min(offer.freeMemoryMiB, offer.freeGuestBudgetMiB, limits.maxGuestMemoryMiB);
    if (!Number.isSafeInteger(cpus) || cpus < 1 || !Number.isSafeInteger(memoryMiB) || memoryMiB < nativeVmMinimumMiB) {
      throw new UsageError(`Provider ${name} needs at least one free core and ${nativeVmMinimumMiB} MiB of available guest RAM for --max-resources.`);
    }
    const size = { cpus, memoryMiB };
    const refusal = memberBootRefusal(view, size, "native-vm", network, architecture);
    if (refusal) throw new UsageError(refusal);
    sizes.set(id, size);
  }
  return sizes;
}

export function selectSpanAdmission(initial: readonly ReadyProviderView[], names: readonly string[] | undefined,
  backend: Backend | undefined, roots: boolean, network: GuestNetwork | undefined, maxResources: boolean | undefined,
  architecture?: GuestArchitecture) {
  const candidates = maxResources && !names?.length
    ? eligibleMembers(initial, { cpus: 1, memoryMiB: nativeVmMinimumMiB }, "native-vm", undefined, roots, network, architecture)
    : initial;
  if (!candidates.length) throw new UsageError("No ready provider can admit a native Span guest for --max-resources.");
  const selected = selectDirectNetworkingProviders(candidates, network, true,
    names?.length ? `span provider ${names.join(", ")}` : "the selected Span members", backend === "native-vm");
  return { selected, memberSizes: maxResources ? maxSpanMemberSizes(selected, network, architecture) : undefined };
}

// Each pinned member has its own queue. Let them prepare roots concurrently, then check the whole
// roster against one fresh set of offers before any member can hold a guest waiting for another.
function maxSpanAdmission({ pool }: Fleet, providers: SpanProvider[], network: GuestNetwork | undefined, architecture: GuestArchitecture | undefined) {
  const staged = Promise.withResolvers<MemberSizes>();
  const pending = new Set(providers.map(provider => provider.id));
  async function refresh(ids: readonly ProviderId[]) {
    await pool.registry.refresh({ waitForUnreachable: false });
    const views = pool.registry.list();
    return maxSpanMemberSizes(ids.map(id => namedReadyProvider(views, id)), network, architecture);
  }
  return async (id: ProviderId, resize?: "member") => {
    if (resize || providers.length === 1) return (await refresh([id])).get(id)!;
    pending.delete(id);
    if (!pending.size) staged.resolve(refresh(providers.map(({ id }) => id)));
    return (await staged.promise).get(id)!;
  };
}

type FleetSpanIo = Pick<SpanOptions, "signal" | "diagnostic" | "processLabel"> & SpanRunIo;
type FleetSpanOptions = {
  home: string;
  mounts: readonly Mount[];
  deadlineAt: number;
  backend: Backend | undefined;
  deadlineHint?: string;
  memberSizes?: MemberSizes;
  /** The origin's own size. The other members keep the request's. */
  originSize?: GuestSize;
  machineStore?: true;
  workspace?: boolean;
};
/** A span's report, with why its scratch directory could not be removed when that failed. */
type FleetSpanReport = SpanReport & { cleanup?: string };

export interface SpanWorkspace {
  readonly path: string;
  readonly applicationPath: string;
  withApplicationFiles<T>(write: (directory: string, signal: AbortSignal) => Promise<T>): Promise<T>;
}

/** The root command of a span: the request's own command, with its environment and directory applied over the member's. */
export function rootCommand(request: Pick<GuestRequest, "command" | "cwd" | "env">): SpanCommand {
  return { path: request.command[0], argv: [...request.command], cwd: request.cwd ?? "",
    env: Object.entries(request.env ?? {}).map(([key, value]) => `${key}=${value}`) };
}

export async function openFleetSpan(fleet: Fleet, binaries: SpanMembers, providers: SpanProvider[], origin: ProviderId,
  request: Omit<GuestRequest, "command">, { home, ...options }: FleetSpanOptions,
  io: Pick<SpanOptions, "signal" | "diagnostic" | "processLabel">, scratchOwner?: SpanScratchOwner):
  Promise<Span & { close(): Promise<FleetSpanReport>; workspace?: SpanWorkspace }> {
  const { mounts, backend } = options;
  for (const { export: name, at } of mounts) {
    if (usesLocalScratch(at)) {
      throw new UsageError(`${localScratch} is reserved for native Span scratch. Mount ${name} elsewhere.`);
    }
    const shared = ["/tmp", "/var/tmp", "/run/fabric-span"].find(dir => at === dir || at.startsWith(`${dir}/`));
    if (shared) throw new UsageError(`A span shares ${shared} between its members, so it cannot also mount ${name} at ${at}. Mount it elsewhere.`);
  }
  const localExports = new Set(scratchOwner ? mounts.map(mount => mount.export) : []);
  if (scratchOwner && providers.length === 1 && backend === "native-vm") {
    return memberSpan(fleet, binaries, providers, origin, request,
      { ...options, localExports, privateDisk: true }, io);
  }
  const { scratch, name } = await createSpanScratch(home, scratchOwner);
  const tmp = scratch.directory, shared = join(tmp, "shared");
  const application = join(shared, "application");
  const files = new AbortController();
  const fileSignal = AbortSignal.any([files.signal, io.signal]);
  const writes = new Set<Promise<unknown>>();
  const workspace: SpanWorkspace | undefined = options.workspace ? {
    path: `${sharedDir}/workspace`,
    applicationPath: `${sharedDir}/application`,
    async withApplicationFiles(write) {
      fileSignal.throwIfAborted();
      const writing = write(application, fileSignal);
      writes.add(writing);
      try { return await writing; } finally { writes.delete(writing); }
    },
  } : undefined;
  let response: { destroy(): void } | undefined;
  const release = async () => {
    files.abort(new Error("Span workspace closed."));
    await Promise.allSettled(writes);
    try {
      // Named sessions release both exports under their runtime lock.
      if (!scratchOwner) await releaseSpanScratch(home, scratch);
    } catch (error) {
      return `could not remove the span's scratch directory ${tmp}: ${errorMessage(error)}`;
    } finally { response?.destroy(); }
  };
  try {
    await mkdir(shared, { mode: 0o700 });
    if (workspace) {
      await mkdir(join(shared, "workspace"), { mode: 0o700 });
      await mkdir(application, { mode: 0o700 });
    }
    // Create on the host so the elected member only needs to open the seed file over 9P.
    await writeFile(join(shared, ".seed-pending"), "", { flag: "wx", mode: 0o600 });
    ({ response } = await publishExport(home, { name, directory: shared, mode: "rw", allow: providers.map(({ id }) => id), ttlMs: maxGrantTtlMs, guestOwners: true },
      scratch.publicationId, io.signal));
    const stopSpan = new AbortController();
    const stopSeed = new AbortController();
    localExports.add(name);
    const span = memberSpan(fleet, binaries, providers, origin, request,
      { ...options, mounts: [...mounts, { export: name, at: sharedDir, mode: "rw" }], localExports },
      { ...io, signal: AbortSignal.any([io.signal, stopSpan.signal]) });
    const seedSignal = AbortSignal.any([io.signal, stopSeed.signal]);
    const seed = publishSpanSeed(shared, join(tmp, "staging"), seedSignal).catch(error => {
      if (seedSignal.aborted) return;
      const detail = errorMessage(error);
      stopSpan.abort(new Error(`Could not initialize the span's shared directories. ${detail}`, { cause: error }));
    });
    // Released once, when every member job has settled, whether the span closed, failed or was cancelled, and
    // whether or not anyone holds it.
    const released = span.ended().then(async () => {
      stopSeed.abort();
      await seed;
      return release();
    });
    return { ...span, ...(workspace && { workspace }), ended: () => released.then(() => {}), close: () => span.close().then(async report => {
      const cleanup = await released;
      return cleanup ? { ...report, cleanup } : report;
    }, async error => {
      await released;
      throw error;
    }) };
  } catch (error) {
    await release();
    throw error;
  }
}

function memberSpan(fleet: Fleet, binaries: SpanMembers, providers: SpanProvider[], origin: ProviderId,
  request: Omit<GuestRequest, "command">, { mounts, deadlineAt, backend, memberSizes, originSize, machineStore, localExports, privateDisk = false,
    deadlineHint = "Pass --deadline DURATION to allow longer, such as --deadline 5m." }:
    Omit<FleetSpanOptions, "home"> & { localExports: ReadonlySet<Mount["export"]>; privateDisk?: boolean },
  io: Pick<SpanOptions, "signal" | "diagnostic" | "processLabel">): Span {
  const { agent, wasmOnly, architecture } = binaries;
  const admission = memberSizes && maxSpanAdmission(fleet, providers, request.network, architecture);
  // Live exports carry changes between members. Snapshot mounts share a sealed version and keep their own caches.
  const memberMounts = mounts.map(mount => ({ ...mount, ...(!mount.snapshot && { coherent: true as const }) }));
  return startSpan({ ...io, providers, origin, startupMs: remainingAdmissionMs(deadlineAt), startupHint: deadlineHint, agent: () => agent,
    async submit(provider, member) {
      const memberBackend = backend ?? (wasmOnly.has(provider.id) ? "wasm" : undefined);
      const size = memberSizes ? memberSizes.get(provider.id) : provider.id === origin && originSize || request.size;
      if (!size) throw new Error(`Missing guest size for Span provider ${provider.name}.`);
      // The member seals its file tree as root and then runs the root command as the requested user.
      const { user, cwd, ...asRoot } = request;
      const job = await fleet.schedule({ ...asRoot, size, ...(machineStore && { machineStore }),
        command: ["/bin/sh", "-ec", bootstrap(privateDisk), "fabric-span-bootstrap", String(member.agent.byteLength), provider.name, user ?? ""] }, {
        signal: member.signal, provider: provider.id, ...(memberBackend && { backend: memberBackend }), deadlineAt,
        mounts: memberMounts, localExports,
        ...(admission && { maxSpanResources: resize => {
          if (!resize) member.prepared?.();
          return admission(provider.id, resize);
        } }),
        onStdin: member.onStdin, span: member.span, onRootStaging: () => member.stagingRoot?.(),
        onEvent: event => {
          if (event.type === "accepted") member.admitted();
          if (event.type === "booted" && event.backend.kind !== "process") member.booted(event.backend);
          if (event.type === "output") return (event.stream === "stdout" ? member.stdout : member.stderr)(Buffer.from(event.data));
        },
      });
      const { outcome } = job;
      if (outcome.status === "done" && outcome.exitCode === 0 && outcome.receipt.kind === "guest") return { receipt: outcome.receipt };
      const error = describe(job);
      const uncertain = outcome.status === "lost" || outcome.status === "unknown";
      return uncertain ? { error, outcome: outcome.status } : { error };
    },
  });
}

/** Run the request's command on a span opened for it, and close the span when the command exits. */
export async function runFleetSpan(fleet: Fleet, binaries: SpanMembers, providers: SpanProvider[], origin: ProviderId,
  request: GuestRequest, options: FleetSpanOptions & { vitest?: VitestRun }, { signal, diagnostic, processLabel, ...io }: FleetSpanIo): Promise<SpanResult & { cleanup?: string }> {
  const span = await openFleetSpan(fleet, binaries, providers, origin, request, options,
    { signal, ...(diagnostic && { diagnostic }), ...(processLabel && { processLabel }) });
  const command = rootCommand(request);
  const run = options.vitest
    ? runVitest(span, command, io, options.vitest)
    : span.run(command, io).then(result => result.exit);
  const close = () => span.close();
  const [ran, report] = await Promise.allSettled([run, options.vitest ? run.then(close, close) : close()]);
  if (ran.status === "rejected") throw ran.reason;
  if (report.status === "rejected") throw report.reason;
  return { exit: report.value.error ? { error: report.value.error } : ran.value, ...report.value };
}

export async function spanCommand(args: string[], help: () => void) {
  const delimiter = args.indexOf("--");
  const { values } = parseArgs({
    args: delimiter < 0 ? args : args.slice(0, delimiter), options: { ...guestOptions,
      provider: { type: "string", multiple: true }, origin: { type: "string" }, backend: { type: "string" },
      "max-resources": { type: "boolean" }, "origin-cpus": { type: "string" }, "origin-memory-mib": { type: "string" }, user: { type: "string" },
      stdin: { type: "boolean" }, record: { type: "string" }, network: { type: "string" }, "report-fd": { type: "string" }, "record-fd": { type: "string" }, help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) { help(); return 0; }
  if (delimiter < 0 || !args[delimiter + 1]) throw new UsageError("Pass a Linux command after --.");
  const maxResources = values["max-resources"];
  if (maxResources && (values.cpus !== undefined || values["memory-mib"] !== undefined)) {
    throw new UsageError("Use --max-resources without --cpus or --memory-mib.");
  }
  const requested = parseGuestArguments(values, "fleet", args.slice(delimiter + 1));
  const ownSize = parseGuestSize({ cpus: values["origin-cpus"], "memory-mib": values["origin-memory-mib"] }, "origin-");
  const originSize = Object.keys(ownSize).length ? { ...requested.request.size, ...ownSize } : undefined;
  if (originSize && (maxResources || !values.origin)) throw new UsageError("--origin-cpus and --origin-memory-mib need --origin and do not go with --max-resources.");
  const backend = spanBackend(values.backend);
  const network = values.network === undefined ? undefined : parseNetworkOption(values.network);
  if (network) requested.request.network = network;
  const roots = requested.image !== undefined || requested.request.root !== undefined;
  if (backend === "wasm" && roots) {
    throw new UsageError("A span with --image or --root needs native-vm.");
  }
  const pinnedBackend = roots ? "native-vm" : backend;
  if (maxResources && pinnedBackend !== "native-vm") {
    throw new UsageError("--max-resources needs --backend native-vm, --image or --root.");
  }
  const reportFd = reportDescriptor(values["report-fd"]);
  const recordFd = recordDescriptor(values["record-fd"], reportFd);
  const reports = runReporter(reportFd ?? 2);
  const stop = new AbortController();
  const { signal } = stop;
  let send: ((number: number) => boolean) | undefined;
  let exitingOn: number | undefined;
  const listeners = (["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"] as const).map(name => [name, () => {
    const number = constants.signals[name];
    const forwarded = exitingOn === undefined && send?.(number);
    if (!forwarded) stop.abort(new Error(`Span interrupted by ${name}`));
    exitingOn = number;
  }] as const);
  for (const [name, listener] of listeners) process.on(name, listener);
  const closed = new Set<Writable>();
  const write = (stream: Writable, bytes: Uint8Array) => {
    if (closed.has(stream)) return Promise.resolve(false);
    return new Promise<boolean>((resolve, reject) => {
      stream.write(bytes, error => {
        if (closed.has(stream) || (error && "code" in error && error.code === "EPIPE")) {
          closed.add(stream);
          resolve(false);
        } else if (error) reject(error);
        else resolve(true);
      });
    });
  };
  // Every write observes its callback. Node also emits errors on the stream itself.
  const onStreamError = () => {};
  process.stdout.on("error", onStreamError);
  process.stderr.on("error", onStreamError);
  const stderr = (bytes: Buffer) => {
    reports.stderr(bytes);
    return write(process.stderr, bytes);
  };
  try {
    const deadlineAt = performance.now() + requested.deadlineMs;
    await using fleet = await openFleet({ signal, roots, rootDeadline: deadlineAt });
    const initial = await selectSpanProviders(fleet, values.provider, requested.architecture, signal);
    const architecture = spanArchitecture(initial, pinnedBackend, requested.architecture);
    const { selected, memberSizes } = selectSpanAdmission(initial, values.provider, pinnedBackend, roots, network, maxResources, architecture);
    const matches = values.origin === undefined ? [selected[0]!]
      : selected.filter(({ capabilities: { id, name } }) => values.origin === id || values.origin === name);
    if (!matches.length) throw new UsageError("--origin must name one of the selected span providers.");
    if (matches.length > 1) throw new UsageError("Multiple span providers match --origin. Use the provider ID.");
    const origin = matches[0]!.capabilities;
    const alike = originSize ? selected.filter(view => view !== matches[0]) : selected;
    if (originSize) assertMembersBoot(matches, originSize, pinnedBackend, network, roots, architecture);
    if (!memberSizes) assertMembersBoot(alike, requested.request.size, pinnedBackend, network, roots, architecture);
    const { request } = await prepareFleetGuest(fleet, requested.request, requested.image, architecture, signal, selected);
    spanRootFits(selected, fleet.architecture);
    const providers = selected.map(({ capabilities: { id, name } }) => ({ id, name }));
    const binaries = await prepareSpanMembers(selected, pinnedBackend, architecture);
    const guest = memberSizes ? request : spanGuest(request, alike, !!fleet.root);
    const { history } = await import("./jobs.ts");
    using store = await history(fleet.home);
    const workload = createHash("sha256").update(JSON.stringify(["span", args])).digest("hex");
    return await reports.finish(store, signal, store.track({
      mode: "span", program: basename(guest.command[0]), workload, ...(!memberSizes && { requested: guest.size }), network: network ?? "isolated",
      placement: providers.map(provider => provider.name).join(", "), reason: `Span starts on ${origin.name} and places eligible child processes on its members.`,
    }, signal, async job => {
      reports.started(job);
      const result = await runFleetSpan(fleet, binaries, providers, origin.id, guest,
        { home: fleet.home, mounts: requested.mounts, deadlineAt, backend: pinnedBackend, ...(memberSizes && { memberSizes }), ...(originSize && { originSize }) }, {
          signal: job.signal, ...(values.stdin && { input: stopInput => addAbortSignal(stopInput, process.stdin) }),
          onDispatch() {
            job.update({ state: "running", providers: providers.map(provider => provider.id) });
          },
          output(fd, bytes) {
            job.output(bytes);
            return fd === 1 ? write(process.stdout, bytes) : stderr(bytes);
          },
          async diagnostic(provider, bytes) { await stderr(Buffer.concat([Buffer.from(`[${provider.name}] `), bytes])); },
          listenForSignals(listener) { send = listener; return () => { send = undefined; }; },
        });
      job.signal.throwIfAborted();
      const { receipt, status } = recordSpanResult(job, result, origin.id);
      if (values.record !== undefined) await writeFile(values.record, result.records.map(record => JSON.stringify(record) + "\n").join(""));
      for (const warning of [...result.members.map(({ warning }) => warning), result.cleanup]) if (warning) reports.report(`fabric: warning: ${warning}`);
      if ("error" in result.exit) reports.report(`fabric: ${result.exit.error}`);
      reports.receipt?.(receipt);
      return "error" in result.exit && exitingOn !== undefined ? 128 + exitingOn : status;
    }, recordFd));
  } catch (error) {
    if (signal.aborted && exitingOn !== undefined) return 128 + exitingOn;
    throw error;
  } finally {
    for (const [name, listener] of listeners) process.removeListener(name, listener);
    // Pending writes to Node's standard streams keep the process alive after the jobs have been cancelled.
    if (signal.aborted && exitingOn !== undefined && (process.stdout.writableLength || process.stderr.writableLength)) {
      process.exit(128 + exitingOn);
    }
    process.stdout.removeListener("error", onStreamError);
    process.stderr.removeListener("error", onStreamError);
  }
}
