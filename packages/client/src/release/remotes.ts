import { sep } from "node:path";
import { fileURLToPath } from "node:url";
import { negotiateContract, parseCapabilityDescriptor, parseSha256, validateAgainstSchema } from "@fabric/contract";
import type { JsonValue } from "@fabric/contract";
import type { ModuleFederation, ModuleFederationRuntimePlugin } from "@module-federation/enhanced/runtime";
import { artifactPlugin } from "../artifact-plugin.ts";
import type { ArtifactPluginOptions } from "../artifact-plugin.ts";
import { field } from "../wire.ts";
import {
  cacheRelease,
  manifestPathFor,
  parsePins,
  readReleaseFile,
  releaseRoot,
} from "./cache.ts";
import type { CachedRelease } from "./cache.ts";
import { containerGate, loadContainer, registerRelease } from "./container.ts";
import { ReleaseRefused } from "./refusal.ts";

type BeforeInitContainerArgs = Parameters<NonNullable<ModuleFederationRuntimePlugin["beforeInitContainer"]>>[0];
type EntryExports = NonNullable<Parameters<NonNullable<ArtifactPluginOptions["loadEntry"]>>[0]["remoteEntryExports"]>;

export interface ReleaseJob {
  readonly capability: string;
  readonly verb: string;
  readonly input: unknown;
  readonly release?: string;
  readonly providerContracts?: readonly number[];
}

export interface AdoptOptions {
  readonly capability?: string;
  readonly providerContracts?: readonly number[];
}

export interface CapabilityResult {
  readonly release: string;
  readonly value: JsonValue;
}

export interface FabricRemotesOptions {
  readonly cache: string;
  readonly pins: readonly { readonly publisher: string; readonly artifactManifest: string }[];
  readonly contracts?: Readonly<Record<string, readonly number[]>>;
  readonly unknownContracts?: readonly number[];
}

export interface FabricRemoteGate extends ModuleFederationRuntimePlugin {
  adopt(directory: string, options?: AdoptOptions): Promise<CachedRelease>;
  submit(job: ReleaseJob): Promise<CapabilityResult>;
  readAsset(digest: string, path: string): Promise<Uint8Array>;
}

interface Waiter {
  readonly job: ReleaseJob;
  readonly resolve: (result: CapabilityResult) => void;
  readonly reject: (error: unknown) => void;
}

type Decision = { readonly waiting: Promise<CapabilityResult> } | { readonly release: CachedRelease };

function contractVersions(value: readonly number[], label: string): readonly number[] {
  if (value.length === 0 || value.length > 64) throw new TypeError(`${label} needs between 1 and 64 contract versions`);
  for (const version of value) {
    if (!Number.isInteger(version) || version < 1) throw new TypeError(`${label} has an invalid contract version`);
  }
  return value;
}

// The container API is fixed by the runtime. get and init are the two methods it calls.
function isEntry(value: unknown): value is EntryExports {
  return typeof field(value, "get") === "function" && typeof field(value, "init") === "function";
}

export function fabricRemotes(options: FabricRemotesOptions): FabricRemoteGate {
  const pins = parsePins(options.pins);
  const contracts = new Map<string, readonly number[]>();
  for (const [capability, versions] of Object.entries(options.contracts ?? {})) {
    contracts.set(capability, contractVersions(versions, capability));
  }
  const unknownContracts = contractVersions(options.unknownContracts ?? [1], "unknown capabilities");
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

  function ours(capability: string): readonly number[] {
    return contracts.get(capability) ?? unknownContracts;
  }

  function agree(capability: string, lists: readonly (readonly number[])[]): number {
    const first = lists[0];
    if (first === undefined) {
      throw new ReleaseRefused("unsupported-contract", { capability, message: `${capability} has no contract versions` });
    }
    let agreed: readonly number[] = first;
    for (const next of lists.slice(1)) {
      const result = negotiateContract(agreed, next);
      if (!result.ok) {
        throw new ReleaseRefused("unsupported-contract", { capability, message: `${capability} has no common contract version` });
      }
      agreed = [result.version];
    }
    const version = agreed[0];
    if (version === undefined) {
      throw new ReleaseRefused("unsupported-contract", { capability, message: `${capability} has no common contract version` });
    }
    return version;
  }

  function accepts(release: CachedRelease, job: ReleaseJob): boolean {
    if (job.release !== undefined && job.release !== release.digest) return false;
    return release.manifest.capabilities[job.capability] !== undefined;
  }

  function match(job: ReleaseJob): CachedRelease | undefined {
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
    const entry = await loadContainer(release, args.remoteInfo.entry.split("/").pop() ?? "");
    if (!isEntry(entry)) throw new TypeError("The federation entry has no get() or init() method");
    return entry;
  }

  function gateContainerRuntime(release: CachedRelease, { required = true } = {}) {
    const federation: unknown = Reflect.get(globalThis, "__FEDERATION__");
    const instances: unknown = typeof federation === "object" && federation !== null ? Reflect.get(federation, "__INSTANCES__") : undefined;
    const runtime = Array.isArray(instances)
      ? instances.find((instance: unknown) => typeof instance === "object" && instance !== null &&
          Reflect.get(instance, "name") === release.name && typeof Reflect.get(instance, "registerPlugins") === "function")
      : undefined;
    if (runtime === undefined) {
      if (!required) return;
      throw new ReleaseRefused("unverified-load", {
        path: release.name,
        message: `${release.name} started without a runtime the gate can reach, so its chunks would not be verified`,
      });
    }
    Reflect.apply(Reflect.get(runtime, "registerPlugins"), runtime, [[containerGate(release.digest)]]);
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

  async function dispatch(release: CachedRelease, job: ReleaseJob): Promise<CapabilityResult> {
    const listed = release.manifest.capabilities[job.capability];
    if (listed === undefined) {
      throw new ReleaseRefused("unknown-capability", { capability: job.capability, message: `${job.capability} is not in this release` });
    }
    const lists = [ours(job.capability), listed.contracts];
    if (job.providerContracts !== undefined) lists.push(job.providerContracts);
    const version = agree(job.capability, lists);
    if (host === undefined) throw new TypeError("Pass fabricRemotes() to createInstance before loading a release");
    const expose = listed.expose.slice(2);
    const loaded: unknown = await host.loadRemote(`${release.name}/${expose}`);
    const descriptor = parseCapabilityDescriptor(field(loaded, "descriptor"));
    if (!descriptor.ok || descriptor.value.id !== job.capability) {
      throw new ReleaseRefused("descriptor-mismatch", { capability: job.capability, message: `${job.capability} descriptor does not match the loaded module` });
    }
    if (!descriptor.value.contracts.includes(version)) {
      throw new ReleaseRefused("unsupported-contract", { capability: job.capability, message: `${job.capability} descriptor does not offer the negotiated contract` });
    }
    const verb = descriptor.value.verbs.find((item) => item.name === job.verb);
    if (verb === undefined) {
      throw new ReleaseRefused("descriptor-mismatch", { capability: job.capability, message: `${job.capability} has no ${job.verb} verb` });
    }
    const input = validateAgainstSchema(verb.input, job.input);
    if (!input.ok) {
      throw new ReleaseRefused("invalid-input", { capability: job.capability, path: input.error.path, message: input.error.message });
    }
    const open = field(loaded, "open");
    if (typeof open !== "function") {
      throw new ReleaseRefused("descriptor-mismatch", { capability: job.capability, message: `${job.capability} has no open() method` });
    }
    const opened: unknown = await open({ contractVersion: version, signal: new AbortController().signal });
    const invoke = field(opened, "invoke");
    if (typeof invoke !== "function") {
      throw new ReleaseRefused("descriptor-mismatch", { capability: job.capability, message: `${job.capability} has no invoke() method` });
    }
    const output: unknown = await invoke(job.verb, input.value);
    const checked = validateAgainstSchema(verb.output, output);
    if (!checked.ok) {
      throw new ReleaseRefused("descriptor-mismatch", { capability: job.capability, path: checked.error.path, message: checked.error.message });
    }
    return { release: release.digest, value: checked.value };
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
    async adopt(directory, adoptOptions) {
      if (host === undefined) throw new TypeError("Pass fabricRemotes() to createInstance before adopting a release");
      const { release, ready } = await critical(async () => {
        const admitted = await cacheRelease(directory, {
          cache: options.cache,
          pins,
          // Once adopted, any expose of the release can be loaded, so every
          // capability it offers must share a contract version with ours.
          prepare(manifest) {
            for (const [id, listed] of Object.entries(manifest.capabilities)) {
              if (listed !== undefined) agree(id, [ours(id), listed.contracts]);
            }
            const capability = adoptOptions?.capability;
            if (capability === undefined) return;
            const listed = manifest.capabilities[capability];
            if (listed === undefined) {
              throw new ReleaseRefused("unknown-capability", { capability, message: `${capability} is not in this release` });
            }
            if (adoptOptions?.providerContracts !== undefined) agree(capability, [ours(capability), listed.contracts, adoptOptions.providerContracts]);
          },
        });
        byDigest.set(admitted.digest, admitted);
        registerRelease(admitted);
        byName.set(admitted.name, admitted);
        if (host === undefined) throw new TypeError("Pass fabricRemotes() to createInstance before adopting a release");
        if (!registered.has(admitted.name)) {
          host.registerRemotes([{ name: admitted.name, entry: admitted.manifestUrl, type: "script" }]);
          registered.add(admitted.name);
        }
        const ready = waiting.filter((item) => accepts(admitted, item.job));
        waiting = waiting.filter((item) => !ready.includes(item));
        return { release: admitted, ready };
      });
      await Promise.all(ready.map(async (item) => {
        try {
          item.resolve(await dispatch(release, item.job));
        } catch (error) {
          item.reject(error);
        }
      }));
      return release;
    },
    async submit(job) {
      const decision: Decision = await critical(async () => {
        const release = match(job);
        if (release === undefined) {
          return { waiting: new Promise<CapabilityResult>((resolve, reject) => { waiting.push({ job, resolve, reject }); }) };
        }
        return { release };
      });
      if ("waiting" in decision) return decision.waiting;
      return dispatch(decision.release, job);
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
