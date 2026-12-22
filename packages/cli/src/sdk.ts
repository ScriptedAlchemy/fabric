import { addAbortListener } from "node:events";
import { resolve } from "node:path";
import { untilAbort } from "@fabric/client/abort";
import { decodeJsonText } from "@fabric/contract";
import type { ArtifactTask, GuestNetwork } from "@fabric/contract";
import { fabricHome } from "@fabric/provider/provider-identity";
import { manifestUrl } from "./build-dir.ts";
import { buildImage } from "./container-image.ts";
import type { BuildImageOptions, ImageRecipe } from "./container-image.ts";
import type { CudaGrant } from "./environment-dispatch.ts";
import { environmentName, parseConfig } from "./environment-store.ts";
import type { EnvironmentRecord } from "./environment-store.ts";
import type { TaskSource } from "./environment-task.ts";
import { openControl } from "./exposes/control.ts";
import { history } from "./jobs.ts";
import { openActor } from "./sdk-actor.ts";
import type { ActorDefinition } from "./sdk-actor.ts";
import { taskCommand } from "./remote-task.ts";
import type { TaskCallOptions, TaskArguments } from "./remote-task.ts";
import { discoverCapabilities } from "./sdk-capabilities.ts";
import type { CapabilityLoadOptions, FabricReleaseOptions } from "./sdk-capabilities.ts";
import { executeCli, recordFd, settledJob, successful } from "./sdk-process.ts";
import { parseRunPlan } from "./sdk-task-plan.ts";
import { connectServices } from "./sdk-services.ts";
import type { ServiceSession, ServiceSessionOptions } from "./sdk-services.ts";
import { sessionReleases, type FabricSession } from "./sdk-session.ts";
import { pinnedStep, plannedStep, settledStep, taskTracer, traceError } from "./sdk-trace.ts";
import type { RunPlan } from "./sdk-task-plan.ts";
import type { CommandIO, CommandResult, OutputSink } from "./sdk-process.ts";
import type { OpenSpan, OpenSpanOptions } from "./exposes/span.ts";

export { ActorOutcomeUnknown } from "./sdk-actor.ts";
export { buildImage, ImageSetupError } from "./container-image.ts";
export type { BuildImageOptions, BuiltImage, ExecOptions, ExecResult, ImageRecipe, ImageSetup } from "./container-image.ts";
export type { BindingClient, BindingOptions, BindingTaskMethods, BindingTaskOptions } from "./bindgen-types.ts";
export type { ActorDefinition, ActorStatus, ActorValue } from "./sdk-actor.ts";
export type { CommandIO, CommandResult, OutputSink } from "./sdk-process.ts";
export type { ProviderPlan, RunPlan } from "./sdk-task-plan.ts";
export type { JobRecord, RegisteredRecord, SettledRecord, SettledState } from "./job-record.ts";
export type { OpenSpan } from "./exposes/span.ts";
export type { CapabilityAdvertisement, CapabilityLoadOptions, CapabilityOrigin, FabricReleaseOptions, LoadedCapability } from "./sdk-capabilities.ts";
export { connectServices } from "./sdk-services.ts";
export type { ServiceCallOptions, ServiceHandle, ServiceSession, ServiceSessionOptions } from "./sdk-services.ts";
export type { FabricSession, SessionImportOptions } from "./sdk-session.ts";
export type { TaskTraceEvent, ServiceTraceEvent, TraceEvent, TraceObserver, TraceOutcome, TraceExecution } from "./sdk-trace.ts";
export type { BeforeTaskCall, BeforeDispatch, TaskArguments, TaskCallOptions, RemoteTask } from "./remote-task.ts";
export type { ArtifactTask } from "@fabric/contract";
export type SessionOptions = Omit<OpenSpanOptions, "home" | "agent" | "assetBase">;

export interface GuestCommandOptions extends CommandIO {
  requires?: readonly string[];
  placement?: "local" | "fleet" | "portable" | "distributed" | "auto" | "project" | { on: string };
  network?: GuestNetwork;
  project?: string | false;
  /** Mount the live project read-write. A single fleet guest otherwise runs on a copy and discards its writes. */
  live?: boolean;
  image?: string;
  root?: string;
  platform?: `linux/${string}`;
  cpus?: number;
  memoryMiB?: number;
  cwd?: string;
  env?: Record<string, string>;
  /**
   * Files the command reads at /fabric/inputs/NAME, by guest name. A relative path is resolved against the project.
   * A file has no size limit, and the receipt records its byte count and SHA-256.
   */
  inputs?: Readonly<Record<string, string>>;
  /** The command's user. With a root, it is looked up in the root's /etc/passwd. */
  user?: string;
  timeout?: string;
  deadline?: string;
}

type Cancellable = Pick<CommandIO, "signal">;

interface PlanChecks extends Cancellable {
  /** Sample fleet offers without reserving capacity or starting work. */
  checkProviders?: boolean;
}

/** Placement and resource options of a run, without its input and output. */
export type PlanOptions = Omit<GuestCommandOptions, Exclude<keyof CommandIO, "signal">> & PlanChecks;

export interface EnvironmentOptions extends Cancellable {
  requires?: readonly string[];
  from?: string;
  live?: string;
  git?: string | readonly string[];
  base?: string;
  placement?: "fleet" | "span" | "project";
  providers?: readonly string[];
  image?: string;
  backend?: "wasm" | "native-vm";
  on?: string;
  cpus?: number;
  memoryMiB?: number;
  idleTimeout?: string;
  allowDispatch?: boolean;
  forward?: readonly string[];
  allowCuda?: CudaGrant;
  fromTask?: TaskSource;
  network?: GuestNetwork;
}

export interface EnvironmentCheckOptions extends Omit<CommandIO, "stdin"> {
  on?: string;
  base?: string;
  deadline?: string;
  requires?: readonly string[];
  expect?: readonly string[];
  frozen?: boolean;
  output?: readonly string[];
}

export interface EnvironmentInfo extends EnvironmentRecord {
  state: "stopped" | "running" | "interrupted" | "snapshot";
  runningOn?: readonly string[];
}

export interface TaskMapOptions extends Cancellable {
  concurrency?: number;
}

export type TaskOutcome =
  | { status: "fulfilled"; value: CommandResult }
  | { status: "rejected"; reason: unknown; id?: string };

export interface Submission {
  id: Promise<string>;
  result: Promise<CommandResult>;
  cancel(): void;
}

function flags(values: Record<string, string | number | readonly string[] | undefined>) {
  return Object.entries(values).flatMap(([key, value]) => {
    if (value === undefined) return [];
    const items = typeof value === "string" || typeof value === "number" ? [value] : value;
    return items.map(item => `--${key}=${item}`);
  });
}

function command(file: string, args: readonly string[], prefix: readonly string[] = []) {
  if (!Array.isArray(args)) throw new TypeError("Provide arguments as a string array.");
  const argv = [file, ...prefix, ...args];
  if (!file || argv.some(arg => typeof arg !== "string" || arg.includes("\0"))) {
    throw new TypeError("Provide an executable and string arguments without NUL characters.");
  }
  return argv;
}

function environmentInfo(row: unknown): EnvironmentInfo {
  if (row && typeof row === "object" && "id" in row && typeof row.id === "string" && "name" in row &&
      "kind" in row && "state" in row && (row.kind === "snapshot" && row.state === "snapshot" ||
        row.kind === "environment" && (row.state === "stopped" || row.state === "running" || row.state === "interrupted"))) {
    const runningOn = "runningOn" in row ? row.runningOn : undefined;
    if (runningOn !== undefined && (!Array.isArray(runningOn) || !runningOn.every(name => typeof name === "string"))) {
      throw new Error("Invalid providers in environment listing.");
    }
    return { id: row.id, name: environmentName(row.name), kind: row.kind, state: row.state, ...parseConfig(row), ...(runningOn && { runningOn }) };
  }
  throw new Error("Invalid environment listing from the Fabric CLI.");
}

function runFlags(options: GuestCommandOptions, project: string) {
  const { placement, env, stdin } = options;
  const where = typeof placement === "object" ? ["--on", placement.on]
    : placement === "project" ? ["--placement", "project"]
    : placement === "fleet" || placement === "portable" ? ["--preset", placement]
    : placement ? [`--${placement}`] : [];
  const workspace = options.project === false || placement === "portable" && options.project === undefined ? ["--no-project"]
    : ["--project", resolve(project, options.project ?? "."), ...options.live ? ["--live"] : []];
  return [...where, ...workspace, ...flags({ requires: options.requires?.join(","), network: options.network, image: options.image, root: options.root, cpus: options.cpus,
    "memory-mib": options.memoryMiB, cwd: options.cwd, user: options.user, timeout: options.timeout, deadline: options.deadline, platform: options.platform }),
    ...Object.entries(env ?? {}).flatMap(([key, value]) => ["--env", `${key}=${value}`]),
    ...Object.entries(options.inputs ?? {}).flatMap(([name, path]) => ["--input", `${name}=${resolve(project, path)}`]),
    ...(stdin !== undefined ? ["--stdin"] : []), "--report-fd", "3", "--record-fd", String(recordFd), "--"];
}

function taskFlags(resources: ArtifactTask, io: TaskCallOptions, project: string) {
  const { execution, requires, image, cpus, memoryMiB } = resources;
  if (execution === "workspace") return ["on", ...requires!, ...flags({ workspace: io.workspace, image, cpus, "report-fd": 3, "record-fd": recordFd }), "--"];
  // A task granted project files sees them live and read-write.
  return ["run", ...(io.project ? ["--no-profile"] : []), ...runFlags({
    project: io.project ?? false, ...(io.project && execution !== "span" && { live: true }), placement: execution === "span" ? "distributed" : "fleet",
    ...(requires && { requires }), ...(image && { image }), ...(cpus && { cpus }), ...(memoryMiB && { memoryMiB }),
  }, project)];
}

export function createFabric(options: { home?: string; project?: string; manifestUrl?: string | URL; releases?: FabricReleaseOptions } = {}) {
  const home = resolve(options.home ?? fabricHome()), project = resolve(options.project ?? ".");
  const source = String(options.manifestUrl ?? manifestUrl());
  const capabilities = discoverCapabilities(home, options.releases);
  const releasesIn = sessionReleases(home, project, options.releases);
  const { beforeCall, beforeDispatch } = options.releases ?? {};
  const lifetime = new AbortController();
  const active = new Set<Promise<unknown>>();
  const sessions = new Set<FabricSession>();
  const services = new Set<ServiceSession>();
  function retain<T>(promise: Promise<T>) {
    active.add(promise);
    const settled = () => active.delete(promise);
    promise.then(settled, settled);
    return promise;
  }
  function clientSignal(signal?: AbortSignal) {
    return signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal;
  }
  function cli(args: readonly string[], io: CommandIO = {}) {
    const signal = clientSignal(io.signal);
    return retain(executeCli(args, home, { ...io, signal }));
  }
  const job = (...params: Parameters<typeof cli>) => cli(...params).then(settledJob);
  function submission(plan: string[], options: CommandIO): Submission {
    const stop = new AbortController();
    const signal = options.signal ? AbortSignal.any([stop.signal, options.signal]) : stop.signal;
    const id = Promise.withResolvers<string>();
    id.promise.catch(() => {});
    const result = job(plan, { ...options, signal, onRecord(record) {
      if (record.type === "registered") id.resolve(record.id);
      options.onRecord?.(record);
    } });
    result.then(done => {
      if (!done.id) id.reject(new Error(done.stderr.toString() || done.diagnostics || "The run ended before creating a job."));
    }, id.reject);
    return { id: id.promise, result, cancel: () => stop.abort(new Error("Fabric submission cancelled.")) };
  }
  function submit(file: string, args: readonly string[] = [], options: GuestCommandOptions = {}) {
    return submission(["run", ...runFlags(options, project), ...command(file, args)], options);
  }
  function run(file: string, args: readonly string[] = [], options: GuestCommandOptions = {}) {
    return submit(file, args, options).result;
  }
  async function call(name: string, args: TaskArguments, io: TaskCallOptions) {
    const signal = io.signal ? AbortSignal.any([io.signal, lifetime.signal]) : lifetime.signal;
    const step = io.onTrace && taskTracer(io.onTrace, name);
    step?.({ phase: "requested" });
    let dispatched: string | undefined;
    try {
      const { match, argv, resources } = await taskCommand(capabilities, name, args, io, signal, beforeCall, beforeDispatch,
        step && (pinned => step(pinnedStep(pinned))));
      signal.throwIfAborted();
      step?.(plannedStep(match.task, resources, io.project !== undefined, io.workspace));
      const output = { signal, ...(io.onReport && { onReport: io.onReport }),
        ...(io.onStdout && { onStdout: io.onStdout }), ...(io.onStderr && { onStderr: io.onStderr }) };
      const result = await job([...taskFlags(resources, io, project), ...argv], { ...output, onRecord(record) {
        if (record.type === "registered") {
          dispatched = record.id;
          step?.({ phase: "dispatched", job: record.id });
        }
        io.onRecord?.(record);
      } });
      if (step) step(await settledStep(home, result.id, result.exitCode));
      return { ...result, origin: match, resources };
    } catch (error) {
      if (step) step(await settledStep(home, dispatched, null, traceError(error, signal)));
      throw error;
    }
  }
  async function plan(flags: readonly string[], argv: readonly string[], { signal, checkProviders }: PlanChecks = {}): Promise<RunPlan> {
    const result = successful(await cli(["run", "--dry-run", "--json", ...(checkProviders ? ["--check-providers"] : []), ...flags, ...argv], signal ? { signal } : {}));
    if (result.clipped.stdout) throw new Error("Run plan exceeds 1 MiB.");
    return parseRunPlan(result.stdout.toString());
  }
  async function cancelJob(id: string) {
    lifetime.signal.throwIfAborted();
    using store = await history(home);
    lifetime.signal.throwIfAborted();
    return store.cancel(id);
  }
  async function manage(args: readonly string[], io: CommandIO = {}) {
    return successful(await cli(["env", ...args], io));
  }
  function environment(name: string) {
    environmentName(name);
    const submit = (file: string, args: readonly string[] = [], io: CommandIO = {}) =>
      submission(["env", "exec", name, "--report-fd", "3", "--record-fd", String(recordFd), ...(io.stdin !== undefined ? ["--stdin"] : []), "--", ...command(file, args)], io);
    const submitCheck = (file: string, args: readonly string[] = [], io: EnvironmentCheckOptions = {}) =>
      submission(["env", "check", name, ...(io.frozen ? ["--frozen"] : []), ...flags({
        "report-fd": 3, "record-fd": recordFd, on: io.on, base: io.base, deadline: io.deadline, requires: io.requires?.join(","), expect: io.expect, output: io.output,
      }),
        "--", ...command(file, args)], io);
    async function read(path: string, io: Cancellable = {}) {
      const result = await manage(["read", name, path], io);
      if (result.clipped.stdout) throw new Error("File exceeds 1 MiB. Use files.stream() to read all its bytes.");
      return result.stdout;
    }
    return {
      name, submit, submitCheck,
      check(...args: Parameters<typeof submitCheck>) { return submitCheck(...args).result; },
      exec(file: string, args: readonly string[] = [], io: CommandIO = {}) {
        return submit(file, args, io).result;
      },
      async start(io?: Cancellable) { await manage(["start", name], io); },
      async stop(io?: Cancellable) { await manage(["stop", name], io); },
      async remove(io?: Cancellable) { await manage(["remove", name], io); },
      async snapshot(snapshot: string, io?: Cancellable) { await manage(["snapshot", name, environmentName(snapshot)], io); },
      files: {
        read,
        async readText(path: string, io?: Cancellable) {
          return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await read(path, io));
        },
        async stream(path: string, write: OutputSink, io?: Cancellable) { await manage(["read", name, path], { ...io, onStdout: write }); },
        async write(path: string, bytes: string | Uint8Array, io?: Cancellable) {
          if (typeof bytes !== "string" && !(bytes instanceof Uint8Array)) throw new TypeError("Write text or bytes.");
          await manage(["write", name, path], { ...io, stdin: bytes });
        },
      },
    };
  }
  async function shutdown() {
    lifetime.abort(new Error("Fabric client closed."));
    await Promise.allSettled([...active]);
    const closed = await Promise.allSettled([
      ...Array.from(sessions, session => session.close()),
      ...Array.from(services, session => session.dispose()),
    ]);
    for (const result of closed) if (result.status === "rejected") throw result.reason;
  }
  let closing: Promise<void> | undefined;
  const close = () => closing ??= shutdown().catch(error => { closing = undefined; throw error; });
  return {
    ...openControl({ home }),
    run, submit, close,
    /** Build a root tar from a container image and a JavaScript setup hook. See buildImage. */
    buildImage(recipe: ImageRecipe, buildOptions: Omit<BuildImageOptions, "home" | "directory"> & { directory?: string }) {
      return retain(buildImage(recipe, { ...buildOptions, home, directory: resolve(project, buildOptions.directory ?? "."), signal: clientSignal(buildOptions.signal) }));
    },
    tasks({ from, signal }: CapabilityLoadOptions = {}) {
      return retain(capabilities.tasks(from, clientSignal(signal)));
    },
    call(name: string, args: TaskArguments = [], options: TaskCallOptions = {}) {
      return retain(call(name, args, { ...options, ...(options.project && { project: resolve(project, options.project) }) }));
    },
    plan(file: string, args: readonly string[] = [], options: PlanOptions = {}) {
      return plan(runFlags(options, project), command(file, args), options);
    },
    capabilities: {
      list({ signal }: Cancellable = {}) {
        return retain(capabilities.list(clientSignal(signal)));
      },
      load<T = unknown>(name: string, contractVersion: number, { from, signal }: CapabilityLoadOptions = {}) {
        return retain(capabilities.load<T>(name, contractVersion, from, clientSignal(signal)));
      },
    },
    async [Symbol.asyncDispose]() { await close(); },
    session(options: SessionOptions = {}) {
      const opening = new AbortController();
      const signal = options.signal ? AbortSignal.any([opening.signal, options.signal]) : opening.signal;
      const config = { ...options, home, signal,
        ...(options.providers && { providers: [...options.providers] }),
        ...(options.mounts && { mounts: options.mounts.map(mount => ({ ...mount })) }) };
      return retain((async () => {
        lifetime.signal.throwIfAborted();
        signal.throwIfAborted();
        using cancelOpen = addAbortListener(lifetime.signal, () => opening.abort(lifetime.signal.reason));
        const remote = await untilAbort(async () => {
          const { loadNodeRemote } = await import(/* webpackIgnore: true */ "@fabric/client/node");
          return loadNodeRemote<typeof import("./exposes/span.ts")>(source, "span");
        }, signal);
        if (typeof remote?.openSpan !== "function") throw new Error("The selected Fabric remote does not expose span.openSpan().");
        if (config.resources === "available" && remote.supportsAvailableResources !== true) {
          throw new Error("The selected Fabric remote does not support resources: available.");
        }
        // A remote from before this option would ignore it and open guests with separate memory.
        if (config.memory !== undefined && remote.supportsCoherentMemory !== true) {
          throw new Error("The selected Fabric remote does not support coherent memory.");
        }
        const span = await remote.openSpan(config);
        const application = releasesIn(span.workspace);
        let report: ReturnType<OpenSpan["close"]> | undefined;
        const close = () => report ??= (async () => {
          let closed: Awaited<ReturnType<OpenSpan["close"]>>;
          let stopped: string | undefined;
          try { stopped = await application.close(); }
          finally { closed = await span.close(); }
          return stopped === undefined ? closed : { ...closed, error: closed.error ? `${closed.error} ${stopped}` : stopped };
        })().finally(() => { sessions.delete(handle); });
        const workspace = span.workspace?.path;
        const handle: FabricSession = { close, members: span.members, ended: () => span.ended(),
          ...(workspace && { workspace }),
          import(contract, options) {
            return retain(application.import(contract, { ...options, signal: clientSignal(options.signal) }));
          },
          run(file, args, options = {}) {
            const cwd = options.cwd ?? (config.resources === "available" || config.memory === "coherent" ? workspace : undefined);
            return retain(span.run(file, args, { ...options, ...(cwd && { cwd }), signal: clientSignal(options.signal) }));
          },
          async [Symbol.asyncDispose]() { await close(); } };
        sessions.add(handle);
        if (signal.aborted) { await close(); signal.throwIfAborted(); }
        return handle;
      })());
    },
    cancel(id: string) { return retain(cancelJob(id)); },
    /** A session closed with this client. Its own dispose() ends it sooner. */
    services(from: string, hostId: string, { signal }: Pick<ServiceSessionOptions, "signal"> = {}) {
      return retain((async () => {
        lifetime.signal.throwIfAborted();
        const session = await connectServices(from, hostId, { home, signal: clientSignal(signal) });
        const dispose = () => session.dispose().then(() => { services.delete(handle); });
        const handle: ServiceSession = { ...session, dispose, [Symbol.asyncDispose]: dispose };
        services.add(handle);
        if (lifetime.signal.aborted) { await dispose(); lifetime.signal.throwIfAborted(); }
        return handle;
      })());
    },
    environments: {
      get: environment,
      async list(io?: Cancellable) {
        const result = await manage(["list", "--json"], io);
        if (result.clipped.stdout) throw new Error("Environment listing exceeds 1 MiB. Use fabric env list --json.");
        const decoded = decodeJsonText(result.stdout.toString());
        if (!decoded.ok || !Array.isArray(decoded.value)) throw new Error("Invalid environment listing from the Fabric CLI.");
        return decoded.value.map(environmentInfo);
      },
      async create(name: string, options: EnvironmentOptions = {}) {
        const env = environment(name);
        const repos = typeof options.git === "string" ? [options.git] : options.git;
        if (options.providers && !options.providers.length) throw new TypeError("Provide at least one provider or omit the list.");
        if (repos && !repos.length) throw new TypeError("Provide at least one Git directory.");
        const { allowCuda, allowDispatch, fromTask, placement } = options;
        if (allowCuda !== undefined && allowDispatch !== true) throw new TypeError("allowCuda requires allowDispatch: true.");
        const explicitPool = placement === "fleet" || placement === "span";
        await manage(["create", name, ...(explicitPool ? [`--${placement}`] : []), ...(allowDispatch === true ? ["--allow-dispatch"] : []),
          ...flags({ placement: explicitPool ? undefined : placement, provider: options.providers, git: repos?.map(root => root && resolve(project, root)),
            requires: options.requires?.join(","), live: options.live && resolve(project, options.live), base: options.base,
            from: options.from && resolve(project, options.from), image: options.image, backend: options.backend,
            on: options.on, network: options.network, cpus: options.cpus, "memory-mib": options.memoryMiB, "idle-timeout": options.idleTimeout,
            forward: options.forward,
            ...(allowCuda !== undefined && { "allow-cuda": allowCuda?.workspace ?? "", "cuda-image": allowCuda?.image }),
            ...(fromTask !== undefined && { "from-task": fromTask?.name ?? "", pin: fromTask?.pin }),
          })], options);
        return env;
      },
      async fork(snapshot: string, name: string, io?: Cancellable) {
        const env = environment(name);
        await manage(["fork", environmentName(snapshot), name], io);
        return env;
      },
      async removeSnapshot(snapshot: string, io?: Cancellable) { await manage(["remove-snapshot", environmentName(snapshot)], io); },
    },
    task(file: string, ...params: [options?: GuestCommandOptions] | [args: readonly string[], options?: GuestCommandOptions]) {
      const [first = {}, second = {}] = params;
      const hasPrefix = Array.isArray(first);
      if (!hasPrefix && (params.length > 1 || !first || typeof first !== "object")) {
        throw new TypeError("Provide task arguments as a string array.");
      }
      const options = (hasPrefix ? second : first) as GuestCommandOptions;
      const prefix = command(file, hasPrefix ? first : []).slice(1);
      const argv = (args: readonly string[] = []) => command(file, args, prefix);
      const flags = runFlags({ ...options, placement: options.placement ?? "fleet" }, project);
      const io: CommandIO = { ...options, ...(options.stdin instanceof Uint8Array && { stdin: Buffer.from(options.stdin) }) };
      const taskSignal = (signal?: AbortSignal) =>
        AbortSignal.any([lifetime.signal, io.signal, signal].filter(s => s !== undefined));
      const execute = (args: readonly string[] = [], { signal }: Cancellable = {}) =>
        submission(["run", ...flags, ...argv(args)], { ...io, signal: taskSignal(signal) });
      async function collect(inputs: readonly (readonly string[])[], { concurrency = 4, signal }: TaskMapOptions, settle: boolean) {
        if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new RangeError("Task concurrency must be a positive integer.");
        // Validate and snapshot every input before the first guest can start.
        const commands = Array.from(inputs, args => argv(args));
        const stop = new AbortController();
        const cancelled = AbortSignal.any([stop.signal, taskSignal(signal)]);
        const outcomes = new Array<TaskOutcome>(commands.length);
        let next = 0;
        const worker = async () => {
          while (!cancelled.aborted && next < commands.length) {
            const i = next++;
            const job = submission(["run", ...flags, ...commands[i]!], { ...io, signal: cancelled });
            try {
              outcomes[i] = { status: "fulfilled", value: await job.result };
            } catch (reason) {
              if (!settle) stop.abort(reason);
              const id = await job.id.catch(() => undefined);
              outcomes[i] = { status: "rejected", reason, ...(id && { id }) };
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(concurrency, commands.length) }, worker));
        if (!settle) cancelled.throwIfAborted();
        while (next < commands.length) outcomes[next++] = { status: "rejected", reason: cancelled.reason };
        return outcomes;
      }
      return {
        submit: execute,
        run(args?: readonly string[], io?: Cancellable) { return execute(args, io).result; },
        plan(args?: readonly string[], io?: PlanChecks) { return plan(flags, argv(args), { ...io, signal: taskSignal(io?.signal) }); },
        async map(inputs: readonly (readonly string[])[], options: TaskMapOptions = {}) {
          const outcomes = await retain(collect(inputs, options, false));
          return outcomes.map(outcome => {
            if (outcome.status === "rejected") throw outcome.reason;
            return outcome.value;
          });
        },
        mapSettled(inputs: readonly (readonly string[])[], options: TaskMapOptions = {}) {
          return retain(collect(inputs, options, true));
        },
      };
    },
    async actor(name: string, definition?: ActorDefinition) {
      lifetime.signal.throwIfAborted();
      const actor = await retain(openActor(home, name, definition, (env, argv, stdin, signal, onJob, ticket) =>
        job(["env", "exec", env, "--report-fd", "3", "--record-fd", String(recordFd), "--actor-dispatch", ticket, "--stdin", "--", ...argv],
          { stdin, ...(signal && { signal }), onRecord(record) {
            if (record.type === "registered") onJob(record.id);
          } }), lifetime.signal));
      return {
        ...actor,
        async call(message: Parameters<typeof actor.call>[0], options?: Parameters<typeof actor.call>[1]) {
          lifetime.signal.throwIfAborted();
          const signal = options?.signal ? AbortSignal.any([options.signal, lifetime.signal]) : lifetime.signal;
          return retain(actor.call(message, { ...options, signal }));
        },
        async recover(...args: Parameters<typeof actor.recover>) {
          lifetime.signal.throwIfAborted();
          await retain(actor.recover(...args));
        },
        async remove() {
          lifetime.signal.throwIfAborted();
          await retain(actor.remove());
        },
      };
    },
  };
}

export type FabricClient = ReturnType<typeof createFabric>;

export { adoptFrom, connectApplicationHost, loadFrom, type LoadFromOptions } from "./remote-origin.ts";
