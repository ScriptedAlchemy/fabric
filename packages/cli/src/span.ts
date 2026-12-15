import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { constants } from "node:os";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import { addAbortSignal } from "node:stream";
import type { Writable } from "node:stream";
import { parseArgs } from "node:util";
import { startSpan } from "@fabric/client/span";
import type { Span, SpanCommand, SpanOptions, SpanProvider, SpanReport, SpanResult, SpanRunIo } from "@fabric/client/span";
import { guestPlatform, parseExportName } from "@fabric/contract";
import type { GuestArchitecture, GuestJob, Mount, ProviderId, ReadyProviderView } from "@fabric/contract";
import { spanExitCode } from "@fabric/contract/span";
import { field } from "@fabric/contract/wire";
import { fabricHome } from "@fabric/provider/provider-identity";
import { attachImage, describe, openFleet } from "./fleet.ts";
import type { Fleet } from "./fleet.ts";
import type { GuestRequest } from "./local.ts";
import { guestOptions, parseGuestArguments, resolveGuestRequest } from "./run.ts";
import { publishExport, withdrawExport } from "./share.ts";
import { publishSpanSeed } from "./span-seed.ts";
import { stagingDirectory, stagingPath } from "./staging.ts";
import { UsageError } from "./usage.ts";

const dayMs = 24 * 60 * 60 * 1000;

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
const bootstrap = `saved_path=$PATH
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
exec "$agent" member --name "$2" --shared ${sharedDir} \${4:+--work-disk} \${3:+--user "$3"}`;

export function spanBackend(value: string | undefined): Backend | undefined {
  if (value === "wasm" || value === "native-vm" || value === undefined) return value;
  throw new UsageError("--backend must be wasm or native-vm.");
}

/**
 * The span's member providers: the named ones, or every ready one. A root runs on one instruction set, so without
 * names only providers of `architecture` are taken when it is given.
 */
export async function selectSpanProviders({ pool }: Pick<Fleet, "pool">, names: readonly string[] = [], architecture?: GuestArchitecture) {
  await pool.registry.refresh();
  const views = pool.registry.list();
  const ready = views.filter((view): view is ReadyProviderView => view.state === "ready" &&
    (names.length > 0 || !architecture || view.capabilities.architecture === architecture));
  const matching = (name: string) => {
    const matches = ready.filter(view => view.capabilities.name === name || view.capabilities.id === name);
    if (!matches.length) throw new UsageError(`No ready provider named ${name}.`);
    if (matches.length !== 1) throw new UsageError(`Multiple ready providers are named ${name}. Use their provider IDs.`);
    return matches[0]!;
  };
  // Discovery lists providers in the order their probes answered. A span that names none takes them in name order,
  // then ID order, so its members and its default origin do not depend on which probe answered first.
  const ordered = (a: ReadyProviderView, b: ReadyProviderView) => {
    const [left, right] = [a, b].map(({ capabilities: { name, id } }) => [name, id] as const);
    return left![0] < right![0] ? -1 : left![0] > right![0] ? 1 : left![1] < right![1] ? -1 : left![1] > right![1] ? 1 : 0;
  };
  const selected = names.length ? names.map(matching) : ready.toSorted(ordered);
  if (!selected.length) throw new Error("No Fabric providers are ready.");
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

async function readAgent() {
  // Loaded on first use, so a program that supplies its own agent never locates a build directory.
  const { buildDir } = await import("./build-dir.ts");
  const path = join(buildDir, "span", "linux-arm64", "fabric-span");
  return readFile(path).catch(error => {
    throw new Error(`Could not load the span agent at ${path}. Run npm run build:native.`, { cause: error });
  });
}

export async function prepareSpanMembers(selected: readonly ReadyProviderView[], backend: Backend | undefined, agent?: Uint8Array) {
  const wasmOnly = new Set<ProviderId>();
  for (const { capabilities: { id, name, backends, architecture } } of selected) {
    if (backend && !backends.some(offer => offer.kind === backend)) throw new UsageError(`Provider ${name} does not offer ${backend} guests.`);
    if (architecture !== "arm64" || !backends.some(offer => offer.kind === "native-vm")) {
      if (backend === "native-vm") throw new UsageError(`The native span agent needs an ARM64 guest. Provider ${name} runs ${guestPlatform(architecture)}.`);
      wasmOnly.add(id);
    }
  }
  return { agent: agent ?? await readAgent(), wasmOnly };
}

type SpanMembers = Awaited<ReturnType<typeof prepareSpanMembers>>;

type FleetSpanIo = Pick<SpanOptions, "signal" | "diagnostic" | "processLabel"> & SpanRunIo;
export type SpanScratch = { directory: string; identity: string };
export type SpanScratchOwner = { id: string; record(scratch: SpanScratch): Promise<void> };
type FleetSpanOptions = { home: string; mounts: readonly Mount[]; deadlineMs: number; backend: Backend | undefined };
/** A span's report, with why its scratch directory could not be removed when that failed. */
type FleetSpanReport = SpanReport & { cleanup?: string };

const scratchPrefix = (ownerId: string) => `span-${ownerId.replaceAll("-", "")}-`;
const scratchExport = (directory: string) => `span-tmp-${basename(directory).slice(5)}`;

export function parseSpanScratch(value: unknown, ownerId: string): SpanScratch | undefined {
  const directory = field(value, "directory"), identity = field(value, "identity");
  if (typeof directory !== "string" || !isAbsolute(directory) || directory !== normalize(directory)) return;
  const name = basename(directory), prefix = scratchPrefix(ownerId);
  if (name.startsWith(prefix) && /^[a-f0-9]{16}$/.test(name.slice(prefix.length)) &&
      typeof identity === "string" && /^\d+:\d+:-?\d+$/.test(identity)) return { directory, identity };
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

/** Withdraw the recorded publication and remove only its original, private scratch directory. */
export async function releaseSpanScratch(home: string, scratch: SpanScratch) {
  const { directory, identity } = scratch;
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
  await withdrawExport(home, scratchExport(directory));
  if (await stillOwned()) await removeScratch(directory);
}

/** The root command of a span: the request's own command, with its environment and directory applied over the member's. */
export function rootCommand(request: Pick<GuestRequest, "command" | "cwd" | "env">): SpanCommand {
  return { path: request.command[0], argv: [...request.command], cwd: request.cwd ?? "",
    env: Object.entries(request.env ?? {}).map(([key, value]) => `${key}=${value}`) };
}

export async function openFleetSpan(fleet: Fleet, binaries: SpanMembers, providers: SpanProvider[], origin: ProviderId,
  request: Omit<GuestRequest, "command">, { home, mounts, deadlineMs, backend }: FleetSpanOptions,
  io: Pick<SpanOptions, "signal" | "diagnostic" | "processLabel">, scratchOwner?: SpanScratchOwner):
  Promise<Span & { close(): Promise<FleetSpanReport> }> {
  for (const { export: name, at } of mounts) {
    if (usesLocalScratch(at)) {
      throw new UsageError(`${localScratch} is reserved for native Span scratch. Mount ${name} elsewhere.`);
    }
    const shared = ["/tmp", "/var/tmp", "/run/fabric-span"].find(dir => at === dir || at.startsWith(`${dir}/`));
    if (shared) throw new UsageError(`A span shares ${shared} between its members, so it cannot also mount ${name} at ${at}. Mount it elsewhere.`);
  }
  const staging = await stagingDirectory(home, "span");
  const tmp = scratchOwner ? join(staging, scratchPrefix(scratchOwner.id) + randomBytes(8).toString("hex"))
    : await mkdtemp(join(staging, "span-"));
  if (scratchOwner) await mkdir(tmp, { mode: 0o700 });
  const shared = join(tmp, "shared");
  const name = parseExportName(scratchOwner ? scratchExport(tmp) : `span-tmp-${randomBytes(6).toString("hex")}`);
  let response: { destroy(): void } | undefined;
  let recorded = false;
  const release = async () => {
    if (response) {
      if (!recorded && name.ok) await withdrawExport(home, name.value).catch(() => {});
      response.destroy();
    }
    if (recorded) return;
    try {
      await removeScratch(tmp);
    } catch (error) {
      return `could not remove the span's scratch directory ${tmp}: ${error instanceof Error ? error.message : String(error)}`;
    }
  };
  try {
    if (scratchOwner) {
      const identity = await scratchIdentity(tmp);
      if (identity === undefined) throw new Error(`Span scratch disappeared at ${tmp}.`);
      // From this point the session that owns the runtime lease can also recover the scratch.
      await scratchOwner.record({ directory: tmp, identity });
      recorded = true;
    }
    await mkdir(shared, { mode: 0o700 });
    if (!name.ok) throw new Error("The span's /tmp export name is invalid.");
    ({ response } = await publishExport(home, { name: name.value, directory: shared, mode: "rw", allow: providers.map(({ id }) => id), ttlMs: dayMs }));
    const stopSpan = new AbortController();
    const stopSeed = new AbortController();
    const span = memberSpan(fleet, binaries, providers, origin, request,
      { mounts: [...mounts, { export: name.value, at: sharedDir, mode: "rw" }], deadlineMs, backend },
      { ...io, signal: AbortSignal.any([io.signal, stopSpan.signal]) });
    const seedSignal = AbortSignal.any([io.signal, stopSeed.signal]);
    const seed = publishSpanSeed(shared, join(tmp, "staging"), seedSignal).catch(error => {
      if (seedSignal.aborted) return;
      const detail = error instanceof Error ? error.message : String(error);
      stopSpan.abort(new Error(`Could not initialize the span's shared directories. ${detail}`, { cause: error }));
    });
    // Released once, when every member job has settled, whether the span closed, failed or was cancelled, and
    // whether or not anyone holds it.
    const released = span.ended().then(async () => {
      stopSeed.abort();
      await seed;
      return release();
    });
    return { ...span, ended: () => released.then(() => {}), close: () => span.close().then(async report => {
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

function memberSpan(fleet: Fleet, binaries: SpanMembers, providers: SpanProvider[], origin: ProviderId,
  request: Omit<GuestRequest, "command">, { mounts, deadlineMs, backend }: Omit<FleetSpanOptions, "home">,
  io: Pick<SpanOptions, "signal" | "diagnostic" | "processLabel">): Span {
  const { agent, wasmOnly } = binaries;
  // Live exports carry changes between members. Snapshot mounts share a sealed version and keep their own caches.
  const memberMounts = mounts.map(mount => ({ ...mount, ...(!mount.snapshot && { coherent: true as const }) }));
  return startSpan({ ...io, providers, origin, startupMs: deadlineMs, agent: () => agent,
    async submit(provider, member) {
      const memberBackend = backend ?? (wasmOnly.has(provider.id) ? "wasm" : undefined);
      // The member seals its file tree as root and then runs the root command as the requested user.
      const { user, cwd, ...asRoot } = request;
      const job = await fleet.schedule({ ...asRoot,
        command: ["/bin/sh", "-ec", bootstrap, "fabric-span-bootstrap", String(member.agent.byteLength), provider.name, user ?? ""] }, {
        signal: member.signal, provider: provider.id, ...(memberBackend && { backend: memberBackend }), deadlineMs,
        mounts: memberMounts,
        onStdin: member.onStdin, span: member.span,
        onEvent: event => {
          if (event.type === "accepted") member.admitted();
          if (event.type === "booted" && event.backend.kind !== "process") member.booted(event.backend);
          if (event.type === "output") return (event.stream === "stdout" ? member.stdout : member.stderr)(Buffer.from(event.data));
        },
      });
      const { outcome } = job;
      if (outcome.status === "done" && outcome.exitCode === 0 && outcome.receipt.kind === "guest") return { receipt: outcome.receipt };
      return { error: describe(job) };
    },
  });
}

/** Run the request's command on a span opened for it, and close the span when the command exits. */
export async function runFleetSpan(fleet: Fleet, binaries: SpanMembers, providers: SpanProvider[], origin: ProviderId,
  request: GuestRequest, options: FleetSpanOptions, { signal, diagnostic, processLabel, ...io }: FleetSpanIo): Promise<SpanResult & { cleanup?: string }> {
  const span = await openFleetSpan(fleet, binaries, providers, origin, request, options,
    { signal, ...(diagnostic && { diagnostic }), ...(processLabel && { processLabel }) });
  const [ran, report] = await Promise.allSettled([span.run(rootCommand(request), io), span.close()]);
  if (ran.status === "rejected") throw ran.reason;
  if (report.status === "rejected") throw report.reason;
  return { exit: report.value.error ? { error: report.value.error } : ran.value.exit, ...report.value };
}

export async function spanCommand(args: string[], help: () => void) {
  const delimiter = args.indexOf("--");
  const { values } = parseArgs({
    args: delimiter < 0 ? args : args.slice(0, delimiter), options: { ...guestOptions,
      provider: { type: "string", multiple: true }, origin: { type: "string" }, backend: { type: "string" },
      stdin: { type: "boolean" }, record: { type: "string" }, help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) { help(); return 0; }
  if (delimiter < 0 || !args[delimiter + 1]) throw new UsageError("Pass a Linux command after --.");
  const requested = parseGuestArguments(values, "fleet", args.slice(delimiter + 1));
  const backend = spanBackend(values.backend);
  if (backend === "wasm" && (requested.image !== undefined || requested.request.root !== undefined)) {
    throw new UsageError("A span with --image or --root needs native-vm.");
  }
  const pinnedBackend = requested.image !== undefined || requested.request.root !== undefined ? "native-vm" : backend;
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
  let stderrMidLine = false;
  const stderr = (bytes: Buffer) => {
    if (bytes.length) stderrMidLine = bytes.at(-1) !== 10;
    return write(process.stderr, bytes);
  };
  try {
    const roots = requested.image !== undefined || requested.request.root !== undefined;
    await using fleet = await openFleet({ signal, roots });
    const selected = await selectSpanProviders(fleet, values.provider, requested.architecture);
    let request: GuestRequest;
    if (requested.image !== undefined) {
      ({ request } = await attachImage(fleet, requested.request, requested.image, requested.architecture, signal, selected));
    } else {
      ({ request } = await resolveGuestRequest(requested.request, undefined, signal));
      if (request.root !== undefined) await fleet.attach({ archive: request.root, ...(requested.architecture && { architecture: requested.architecture }) });
    }
    spanRootFits(selected, fleet.architecture);
    const providers = selected.map(({ capabilities: { id, name } }) => ({ id, name }));
    const origin = values.origin === undefined ? providers[0] : providers.find(({ id, name }) => values.origin === id || values.origin === name);
    if (!origin) throw new UsageError("--origin must name one of the selected span providers.");
    if (values.origin && providers.filter(({ name }) => values.origin === name).length > 1) {
      throw new UsageError("Multiple span providers match --origin. Use the provider ID.");
    }
    const binaries = await prepareSpanMembers(selected, pinnedBackend);
    const memoryMiB = request.size.memoryMiB ?? Math.min(2048, ...selected.map(view => view.capabilities.limits.maxGuestMemoryMiB));
    const result = await runFleetSpan(fleet, binaries, providers, origin.id, { ...request, size: { ...request.size, memoryMiB } },
      { home: fabricHome(), mounts: requested.mounts, deadlineMs: requested.deadlineMs, backend: pinnedBackend }, {
        signal, ...(values.stdin && { input: stopInput => addAbortSignal(stopInput, process.stdin) }),
        output: (fd, bytes) => fd === 1 ? write(process.stdout, bytes) : stderr(bytes),
        async diagnostic(provider, bytes) { await stderr(Buffer.concat([Buffer.from(`[${provider.name}] `), bytes])); },
        listenForSignals(listener) { send = listener; return () => { send = undefined; }; },
      });
    signal.throwIfAborted();
    if (values.record !== undefined) await writeFile(values.record, result.records.map(record => JSON.stringify(record) + "\n").join(""));
    for (const warning of [...result.members.map(({ warning }) => warning), result.cleanup]) if (warning) {
      await stderr(Buffer.from(`${stderrMidLine ? "\n" : ""}fabric: warning: ${warning}\n`));
    }
    if ("error" in result.exit) await stderr(Buffer.from(`${stderrMidLine ? "\n" : ""}fabric: ${result.exit.error}\n`));
    await stderr(Buffer.from(`${stderrMidLine ? "\n" : ""}fabric: receipt ${JSON.stringify({ kind: "span", members: result.members, exit: result.exit })}\n`));
    return "error" in result.exit && exitingOn !== undefined ? 128 + exitingOn : spanExitCode(result.exit);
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
