import { randomUUID } from "node:crypto";
import { sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { parseCapabilityDescriptor, parseSha256, validateAgainstSchema } from "@fabric/contract";
import type { CapabilityDescriptor, JsonValue } from "@fabric/contract";
import { createInstance, getInstance } from "@module-federation/runtime";
import type { ModuleFederation, ModuleFederationRuntimePlugin } from "@module-federation/runtime";
import { artifactPlugin } from "../artifact-plugin.ts";
import type { ArtifactPluginOptions } from "../artifact-plugin.ts";
import { untilAbort } from "../abort.ts";
import { field } from "@fabric/contract/wire";
import {
  cacheRelease,
  manifestPathFor,
  parsePins,
  readReleaseFile,
  releaseRoot,
} from "./cache.ts";
import type { CachedRelease, ReleaseFileSource } from "./cache.ts";
import { containerGate, loadContainer, registerRelease } from "./container.ts";
import { ReleaseRefused } from "./refusal.ts";

type BeforeInitContainerArgs = Parameters<NonNullable<ModuleFederationRuntimePlugin["beforeInitContainer"]>>[0];
type EntryExports = NonNullable<Parameters<NonNullable<ArtifactPluginOptions["loadEntry"]>>[0]["remoteEntryExports"]>;

export interface ReleaseOpenRequest {
  readonly capability: string;
  readonly release?: string;
  /** The one contract version the caller speaks. Defaults to the gate's version for the capability. */
  readonly contractVersion?: number;
}

export interface ReleaseJob extends ReleaseOpenRequest {
  readonly verb: string;
  readonly input: unknown;
}

export interface ReleaseSubmitOptions {
  readonly signal?: AbortSignal;
}

export interface ReleaseOpenOptions extends ReleaseSubmitOptions {
  /** Local application context, such as resources and already opened dependencies. */
  readonly context?: Readonly<Record<string, unknown>>;
  /** Let an owning runtime retain dependencies until an aborted open finishes disposal. */
  readonly waitForCleanup?: boolean;
}

export interface OpenReleaseCapability extends AsyncDisposable {
  readonly release: string;
  readonly contractVersion: number;
  readonly descriptor: CapabilityDescriptor;
  /** Trusted, same-process capability object for direct dependency binding. */
  readonly instance: unknown;
  invoke(verb: string, input: unknown, options?: ReleaseSubmitOptions): Promise<JsonValue>;
  close(): Promise<void>;
}

export interface AdoptOptions extends ReleaseSubmitOptions {
  readonly capability?: string;
  readonly contractVersion?: number;
}

export interface CapabilityResult {
  readonly release: string;
  readonly value: JsonValue;
}

export interface FabricRemotesOptions {
  readonly cache: string;
  readonly pins: readonly { readonly publisher: string; readonly artifactManifest: string }[];
  /** The one contract version this consumer speaks for each capability. A capability not named here is version 1. */
  readonly contracts?: Readonly<Record<string, number>>;
}

export interface FabricRemoteGate extends ModuleFederationRuntimePlugin {
  adopt(source: string | ReleaseFileSource, options?: AdoptOptions): Promise<CachedRelease>;
  open(request: ReleaseOpenRequest, options?: ReleaseOpenOptions): Promise<OpenReleaseCapability>;
  submit(job: ReleaseJob, options?: ReleaseSubmitOptions): Promise<CapabilityResult>;
  readAsset(digest: string, path: string): Promise<Uint8Array>;
}

interface Waiter {
  readonly request: ReleaseOpenRequest;
  readonly resolve: (result: CachedRelease) => void;
  readonly reject: (error: unknown) => void;
}

type Decision = { readonly waiting: Promise<CachedRelease> } | { readonly release: CachedRelease };

function contractVersion(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`${label} has an invalid contract version`);
  return value;
}

// The container API is fixed by the runtime. get and init are the two methods it calls.
function isEntry(value: unknown): value is EntryExports {
  return typeof field(value, "get") === "function" && typeof field(value, "init") === "function";
}

export function createReleaseHost(options: FabricRemotesOptions) {
  const gate = fabricRemotes(options);
  const host = createInstance({ name: `fabric_release_host_${randomUUID()}`, remotes: [], plugins: [gate] });
  return { host, gate };
}

export function fabricRemotes(options: FabricRemotesOptions): FabricRemoteGate {
  const pins = parsePins(options.pins);
  const contracts = new Map<string, number>();
  for (const [capability, version] of Object.entries(options.contracts ?? {})) {
    contracts.set(capability, contractVersion(version, capability));
  }
  const byDigest = new Map<string, CachedRelease>();
  const byName = new Map<string, CachedRelease>();
  const registered = new Set<string>();
  let waiting: Waiter[] = [];
  let chain: Promise<void> = Promise.resolve();
  let host: ModuleFederation | undefined;

  function critical<T>(run: () => Promise<T>): Promise<T> {
    const result = chain.then(run, run);
    chain = result.then(() => undefined, () => undefined);
    return result;
  }

  // The caller names one version. A version this gate was given for the capability must match it.
  function versionFor(capability: string, requested?: number): number {
    const ours = contracts.get(capability);
    if (requested === undefined) return ours ?? 1;
    contractVersion(requested, capability);
    if (ours !== undefined && ours !== requested) {
      throw new ReleaseRefused("unsupported-contract", { capability, message: `${capability} version ${requested} is not version ${ours} that this consumer speaks` });
    }
    return requested;
  }

  function declares(capability: string, declared: number, version: number): void {
    if (declared !== version) {
      throw new ReleaseRefused("unsupported-contract", { capability, message: `${capability} declares contract version ${declared}, not ${version}` });
    }
  }

  function accepts(release: CachedRelease, job: ReleaseOpenRequest): boolean {
    if (job.release !== undefined && job.release !== release.digest) return false;
    return release.manifest.capabilities[job.capability] !== undefined;
  }

  function match(job: ReleaseOpenRequest): CachedRelease | undefined {
    if (job.release !== undefined) {
      const digest = parseSha256(job.release);
      if (!digest.ok) throw new ReleaseRefused("invalid-manifest", { message: digest.error.message });
      const release = byDigest.get(digest.value);
      if (release === undefined) return undefined;
      if (release.manifest.capabilities[job.capability] === undefined) {
        throw new ReleaseRefused("unknown-capability", {
          capability: job.capability,
          message: `${job.capability} is not in release ${release.name}`,
        });
      }
      return release;
    }
    let found: CachedRelease | undefined;
    for (const release of byDigest.values()) found = accepts(release, job) ? release : found;
    return found;
  }

  function located(path: string): { readonly release: CachedRelease; readonly relative: string } | undefined {
    for (const release of byDigest.values()) {
      const root = releaseRoot(release);
      if (!path.startsWith(root)) continue;
      return { release, relative: path.slice(root.length).split(sep).join("/") };
    }
    return undefined;
  }

  async function loadEntry(args: Parameters<NonNullable<ArtifactPluginOptions["loadEntry"]>>[0]): Promise<EntryExports | undefined> {
    const release = byName.get(args.remoteInfo.name);
    if (release === undefined) return;
    const remote = args.origin.options.remotes.find((item) => item.name === args.remoteInfo.name);
    const registeredEntry = remote && "entry" in remote ? remote.entry : undefined;
    if (registeredEntry !== release.manifestUrl) {
      throw new ReleaseRefused("unverified-load", {
        path: registeredEntry ?? args.remoteInfo.entry,
        message: `${release.name} is registered with an entry outside the verified cache`,
      });
    }
    const entryUrl = new URL(args.remoteInfo.entry.replace(/^https:(?=file:)/, ""), release.manifestUrl);
    const hit = entryUrl.protocol === "file:" ? located(fileURLToPath(entryUrl)) : undefined;
    if (hit === undefined || hit.release !== release) {
      throw new ReleaseRefused("unverified-load", {
        path: args.remoteInfo.entry,
        message: `${release.name} has an entry outside its verified cache`,
      });
    }
    const entry = await loadContainer(release, hit.relative);
    if (!isEntry(entry)) throw new TypeError("The federation entry has no get() or init() method");
    return entry;
  }

  function gateContainerRuntime(release: CachedRelease, { required = true } = {}) {
    const runtime = getInstance(instance => instance.name === release.name);
    if (runtime === null) {
      if (!required) return;
      throw new ReleaseRefused("unverified-load", {
        path: release.name,
        message: `${release.name} started without a runtime the gate can reach, so its chunks would not be verified`,
      });
    }
    runtime.registerPlugins([containerGate(release.digest)]);
  }

  // A release's container gets its own share scope, so the shared modules it
  // uses are the ones in its verified files, never another provider's.
  function isolate(release: CachedRelease, args: BeforeInitContainerArgs): BeforeInitContainerArgs {
    // The bundled container accepts plugins in its init options; the SDK declaration omits them.
    const options = args.remoteEntryInitOptions as typeof args.remoteEntryInitOptions & { plugins?: ModuleFederationRuntimePlugin[] };
    const keys = typeof options.shareScopeKeys === "string" ? [options.shareScopeKeys] : [...options.shareScopeKeys];
    const scopes: Record<string, BeforeInitContainerArgs["shareScope"]> = {};
    for (const key of keys) scopes[key] = {};
    const isolated = Object.defineProperty(
      { ...options, plugins: [...(options.plugins ?? []), containerGate(release.digest)] },
      "shareScopeMap",
      { value: scopes, enumerable: false },
    );
    return { ...args, shareScope: scopes[keys[0] ?? "default"] ?? {}, remoteEntryInitOptions: isolated };
  }

  const base = artifactPlugin({
    async read(url) {
      const hit = url.protocol === "file:" ? located(fileURLToPath(url)) : undefined;
      if (hit === undefined) {
        throw new ReleaseRefused("digest-mismatch", { message: "The manifest is outside the verified cache" });
      }
      const bytes = await readReleaseFile(hit.release, manifestPathFor(hit.release, hit.relative));
      return new Response(Buffer.from(bytes));
    },
    loadEntry,
  });

  function invocation(descriptor: CapabilityDescriptor, name: string, value: unknown) {
    const capability = descriptor.id;
    const verb = descriptor.verbs.find((item) => item.name === name);
    if (verb === undefined) {
      throw new ReleaseRefused("descriptor-mismatch", { capability, message: `${capability} has no ${name} verb` });
    }
    if (verb.stream) {
      throw new ReleaseRefused("invalid-input", { capability, message: `${capability}.${name} streams and cannot be invoked as a unary verb` });
    }
    const input = validateAgainstSchema(verb.input, value);
    if (!input.ok) {
      throw new ReleaseRefused("invalid-input", { capability, path: input.error.path, message: input.error.message });
    }
    return { verb, input: input.value };
  }

  function waitForRelease(request: ReleaseOpenRequest, signal: AbortSignal): Promise<CachedRelease> {
    return new Promise((resolve, reject) => {
      const remove = () => {
        signal.removeEventListener("abort", abort);
        waiting = waiting.filter((item) => item !== waiter);
      };
      const waiter: Waiter = {
        request,
        resolve(release) { remove(); resolve(release); },
        reject(error) { remove(); reject(error); },
      };
      const abort = () => waiter.reject(signal.reason);
      waiting.push(waiter);
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    });
  }

  async function selected(request: ReleaseOpenRequest, signal: AbortSignal): Promise<CachedRelease> {
    const decision: Decision = await critical(async () => {
      signal.throwIfAborted();
      const release = match(request);
      return release === undefined ? { waiting: waitForRelease(request, signal) } : { release };
    });
    return "waiting" in decision ? decision.waiting : decision.release;
  }

  async function disposeCapability(instance: unknown): Promise<void> {
    const dispose = field(instance, Symbol.asyncDispose) ?? field(instance, "close");
    if (typeof dispose === "function") await dispose.call(instance);
  }

  async function openCapability(request: ReleaseOpenRequest, openOptions: ReleaseOpenOptions = {}, job?: ReleaseJob): Promise<OpenReleaseCapability> {
    if (host === undefined) throw new TypeError("Pass fabricRemotes() to createInstance before opening a release");
    const runtime = host;
    const lifetime = new AbortController();
    const signal = openOptions.signal === undefined ? lifetime.signal : AbortSignal.any([lifetime.signal, openOptions.signal]);
    let instance: unknown;
    try {
      const release = await untilAbort(() => selected(request, signal), signal);
      const listed = release.manifest.capabilities[request.capability];
      if (listed === undefined) {
        throw new ReleaseRefused("unknown-capability", { capability: request.capability, message: `${request.capability} is not in this release` });
      }
      const version = versionFor(request.capability, request.contractVersion);
      // Refuse an incompatible release before evaluating its module.
      declares(request.capability, listed.contract, version);
      const loaded: unknown = await untilAbort(() => runtime.loadRemote(`${release.name}/${listed.expose.slice(2)}`), signal);
      const descriptor = parseCapabilityDescriptor(field(loaded, "descriptor"));
      if (!descriptor.ok || descriptor.value.id !== request.capability ||
          (listed.descriptor !== undefined && !isDeepStrictEqual(listed.descriptor, descriptor.value))) {
        throw new ReleaseRefused("descriptor-mismatch", { capability: request.capability, message: `${request.capability} descriptor does not match the loaded module` });
      }
      declares(request.capability, descriptor.value.contract, version);
      // A one-shot job must be valid before open() can allocate resources.
      if (job !== undefined) invocation(descriptor.value, job.verb, job.input);
      const open = field(loaded, "open");
      if (typeof open !== "function") {
        throw new ReleaseRefused("descriptor-mismatch", { capability: request.capability, message: `${request.capability} has no open() method` });
      }
      const context = {
        ...openOptions.context,
        contractVersion: version,
        signal,
        readAsset: (path: string) => readReleaseFile(release, manifestPathFor(release, path), signal),
      };
      signal.throwIfAborted();
      instance = openOptions.waitForCleanup
        ? await open.call(loaded, context)
        : await untilAbort(() => open.call(loaded, context), signal, disposeCapability);
      signal.throwIfAborted();
      const invoke = field(instance, "invoke");
      if (typeof invoke !== "function") {
        throw new ReleaseRefused("descriptor-mismatch", { capability: request.capability, message: `${request.capability} has no invoke() method` });
      }
      const opened = instance;
      const active = new Set<Promise<unknown>>();
      let closing: Promise<void> | undefined;
      const close = () => {
        if (closing !== undefined) return closing;
        const done = Promise.withResolvers<void>();
        closing = done.promise;
        signal.removeEventListener("abort", abort);
        lifetime.abort();
        // Cancellation settles the caller promptly; resources outlive the actual invocation.
        Promise.allSettled([...active]).then(() => disposeCapability(opened)).then(done.resolve, done.reject);
        return closing;
      };
      const abort = () => { void close().catch(() => {}); };
      signal.addEventListener("abort", abort, { once: true });
      return {
        release: release.digest,
        contractVersion: version,
        descriptor: descriptor.value,
        instance: opened,
        async invoke(name, value, callOptions = {}) {
          const call = new AbortController();
          const signals = [signal, call.signal];
          if (callOptions.signal !== undefined) signals.push(callOptions.signal);
          const callSignal = AbortSignal.any(signals);
          try {
            callSignal.throwIfAborted();
            const checked = invocation(descriptor.value, name, value);
            const task = Promise.resolve().then(() => {
              callSignal.throwIfAborted();
              return invoke.call(opened, name, checked.input, { signal: callSignal });
            });
            active.add(task);
            task.then(() => active.delete(task), () => active.delete(task));
            const output: unknown = await untilAbort(() => task, callSignal);
            const result = validateAgainstSchema(checked.verb.output, output);
            if (!result.ok) {
              throw new ReleaseRefused("descriptor-mismatch", { capability: request.capability, path: result.error.path, message: result.error.message });
            }
            return result.value;
          } finally {
            call.abort();
          }
        },
        close,
        [Symbol.asyncDispose]: close,
      };
    } catch (error) {
      const cancelled = signal.aborted;
      lifetime.abort();
      const cleanup = disposeCapability(instance).catch(() => {});
      if (!cancelled || openOptions.waitForCleanup) await cleanup;
      throw error;
    }
  }

  function snapshotExposes(snapshot: unknown): readonly string[] {
    const modules = field(snapshot, "modules");
    if (!Array.isArray(modules)) return [];
    const paths: string[] = [];
    for (const module of modules) {
      const modulePath = field(module, "modulePath");
      if (typeof modulePath === "string") paths.push(modulePath);
    }
    return paths;
  }

  const gate: FabricRemoteGate = {
    name: "fabric_remotes",
    apply(instance) {
      host = instance;
    },
    // Only requests for an adopted release are answered here. Other remotes
    // on the host load as they would without the gate; a release's own
    // container is gated separately, by containerGate().
    fetch(url, init) {
      const parsed = new URL(url);
      const hit = parsed.protocol === "file:" ? located(fileURLToPath(parsed)) : undefined;
      if (hit === undefined) return;
      if (parsed.pathname.endsWith(".json")) return base.fetch?.(url, init);
      return readReleaseFile(hit.release, manifestPathFor(hit.release, hit.relative)).then((bytes) => new Response(Buffer.from(bytes)));
    },
    loadEntry,
    beforeInitContainer(args) {
      const release = byName.get(args.remoteInfo.name);
      if (release === undefined) return args;
      // Gate the container's runtime before init() too, when it already exists, so nothing init()
      // might load runs ungated; initContainer below is the check that refuses a missing runtime.
      gateContainerRuntime(release, { required: false });
      return isolate(release, args);
    },
    // A container built without `shared` never initialises sharing, so it never registers the plugins
    // passed in its init options. Register the gate on the container's own runtime here, before any of
    // its chunks can load; registering it twice is a no-op because plugins are keyed by name.
    initContainer(args) {
      const release = byName.get(args.remoteInfo.name);
      if (release !== undefined) gateContainerRuntime(release);
      return args;
    },
    afterLoadSnapshot(args) {
      const release = byName.get(args.moduleInfo.name);
      if (release === undefined) return args;
      const exposes = snapshotExposes(args.remoteSnapshot);
      for (const capability of Object.values(release.manifest.capabilities)) {
        if (capability !== undefined && !exposes.includes(capability.expose)) {
          throw new ReleaseRefused("missing-expose", {
            path: capability.expose,
            message: `${capability.expose} is missing from the loaded federation snapshot`,
          });
        }
      }
      return args;
    },
    async adopt(source, adoptOptions) {
      if (host === undefined) throw new TypeError("Pass fabricRemotes() to createInstance before adopting a release");
      const capability = adoptOptions?.capability;
      const contractVersion = adoptOptions?.contractVersion;
      // Cache I/O must not hold selection of releases that are already verified.
      // Concurrent cache writers publish immutable files without replacing each other.
      const admitted = await cacheRelease(source, {
        cache: options.cache,
        pins,
        ...(adoptOptions?.signal && { signal: adoptOptions.signal }),
        prepare(manifest) {
          // Once adopted, any expose of this release can be loaded by the host.
          for (const [id, listed] of Object.entries(manifest.capabilities)) {
            if (listed !== undefined) declares(id, listed.contract, versionFor(id));
          }
          if (capability === undefined) return;
          const listed = manifest.capabilities[capability];
          if (listed === undefined) {
            throw new ReleaseRefused("unknown-capability", { capability, message: `${capability} is not in this release` });
          }
          if (contractVersion !== undefined) declares(capability, listed.contract, versionFor(capability, contractVersion));
        },
      });
      const { release, ready } = await critical(async () => {
        adoptOptions?.signal?.throwIfAborted();
        byDigest.set(admitted.digest, admitted);
        registerRelease(admitted);
        byName.set(admitted.name, admitted);
        if (host === undefined) throw new TypeError("Pass fabricRemotes() to createInstance before adopting a release");
        if (!registered.has(admitted.name)) {
          host.registerRemotes([{ name: admitted.name, entry: admitted.manifestUrl, type: "script" }]);
          registered.add(admitted.name);
        }
        // A pinned waiter also settles when its release lacks the requested capability.
        const ready = waiting.filter((item) => item.request.release === admitted.digest || accepts(admitted, item.request));
        waiting = waiting.filter((item) => !ready.includes(item));
        return { release: admitted, ready };
      });
      // Adoption publishes the release; it does not wait for newly opened services or jobs to finish.
      for (const item of ready) item.resolve(release);
      return release;
    },
    open: openCapability,
    async submit(job, submitOptions = {}) {
      const capability = await openCapability(job, submitOptions, job);
      let value: JsonValue;
      try {
        value = await capability.invoke(job.verb, job.input);
      } catch (error) {
        const cleanup = capability.close().catch(() => {});
        if (!submitOptions.signal?.aborted) await cleanup;
        throw error;
      }
      await capability.close();
      return { release: capability.release, value };
    },
    async readAsset(digest, path) {
      const parsed = parseSha256(digest);
      if (!parsed.ok) throw new ReleaseRefused("invalid-manifest", { path, message: parsed.error.message });
      const release = byDigest.get(parsed.value);
      if (release === undefined) {
        throw new ReleaseRefused("digest-mismatch", { path, message: "This digest is not an admitted release" });
      }
      return readReleaseFile(release, path);
    },
  };
  return gate;
}
