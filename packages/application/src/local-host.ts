import { validateAgainstSchema } from "@fabric/contract";
import type { JsonValue } from "@fabric/contract";
import {
  parseApplicationServiceInfo,
  parseApplicationServiceReference,
  parseApplicationServiceRequest,
} from "@fabric/contract/application";
import { ApplicationCreateNotSent, ApplicationError, createBeforeDispatch, throwIfAborted, untilApplicationAbort } from "./errors.ts";
import type {
  ApplicationCallOptions,
  ApplicationHost,
  ApplicationServiceInfo,
  ApplicationServiceReference,
  ApplicationServiceRequest,
  LoadedApplicationCapability,
  LocalApplicationHost,
  LocalApplicationHostOptions,
} from "./types.ts";

interface DependencyLease {
  readonly host: ApplicationHost;
  readonly reference: ApplicationServiceReference;
}

interface Instance {
  readonly request: ApplicationServiceRequest;
  readonly lifetime: AbortController;
  readonly dependents: Set<string>;
  readonly dependencies: DependencyLease[];
  readonly active: Set<Promise<unknown>>;
  readonly acquisitions: Set<Promise<void>>;
  opening: Promise<ApplicationServiceInfo>;
  loading?: Promise<LoadedApplicationCapability>;
  loaded?: LoadedApplicationCapability;
  info?: ApplicationServiceInfo;
  closing?: Promise<void>;
  capabilityClosing?: Promise<void>;
  capabilityErrorReported?: boolean;
  cleanup?: Promise<void>;
}

function reference(host: string, name: string): ApplicationServiceReference {
  const parsed = parseApplicationServiceReference({ host, name });
  if (!parsed.ok) throw new ApplicationError("invalid-reference", `${parsed.error.path}: ${parsed.error.message}`);
  return parsed.value;
}

function key(ref: ApplicationServiceReference): string {
  return `${ref.host}/${ref.name}`;
}

/** Remote bindings expose only schema-checked asynchronous calls, never copied objects. */
export function applicationDependency(host: ApplicationHost, info: ApplicationServiceInfo): unknown {
  const invoke = async (verb: string, input: unknown, options?: ApplicationCallOptions): Promise<JsonValue> => {
    const descriptor = info.descriptor.verbs.find(item => item.name === verb);
    if (descriptor === undefined) throw new ApplicationError("unknown-verb", `${info.capability} has no ${verb} verb`);
    const checked = validateAgainstSchema(descriptor.input, input);
    if (!checked.ok) throw new ApplicationError("invalid-input", `${checked.error.path}: ${checked.error.message}`);
    const output = await host.invoke(info.name, verb, checked.value, options);
    const result = validateAgainstSchema(descriptor.output, output);
    if (!result.ok) throw new ApplicationError("invalid-output", `${result.error.path}: ${result.error.message}`);
    return result.value;
  };
  const methods: Record<string, unknown> = Object.create(null);
  Object.defineProperty(methods, "invoke", { value: invoke, enumerable: true });
  for (const verb of info.descriptor.verbs) {
    // Do not make a thenable, or overwrite the generic invocation entry point.
    if (verb.name === "then" || verb.name === "invoke") continue;
    Object.defineProperty(methods, verb.name, {
      value: (input: unknown, options?: ApplicationCallOptions) => invoke(verb.name, input, options),
      enumerable: true,
    });
  }
  return Object.freeze(methods);
}

export function createLocalApplicationHost(options: LocalApplicationHostOptions): LocalApplicationHost {
  reference(options.id, "host");
  if (typeof options.load !== "function") throw new TypeError("An application host needs a module loader");
  const resources = new Map<string, unknown>();
  const instances = new Map<string, Instance>();
  // A name can never silently select a different instance for an attached observer.
  const usedNames = new Set<string>();
  const connectors = new Set<(id: string) => ApplicationHost | undefined>();
  let disposed = false;
  let disposal: Promise<void> | undefined;

  function openHost(): void {
    if (disposed) throw new ApplicationError("host-closed", `Application host ${options.id} is closed`);
  }

  function find(name: string): Instance {
    reference(options.id, name);
    const instance = instances.get(name);
    if (instance === undefined) {
      throw new ApplicationError(usedNames.has(name) ? "service-closed" : "service-missing", `${options.id}/${name} is not running`);
    }
    return instance;
  }

  async function peer(id: string): Promise<ApplicationHost> {
    if (id === options.id) return host;
    const configured = await options.resolveHost?.(id);
    if (configured !== undefined) {
      if (configured.id !== id) throw new ApplicationError("host-mismatch", `Resolver returned ${configured.id} for ${id}`);
      return configured;
    }
    let found: ApplicationHost | undefined;
    for (const resolve of connectors) {
      const next = resolve(id);
      if (next === undefined) continue;
      if (next.id !== id) throw new ApplicationError("host-mismatch", `Resolver returned ${next.id} for ${id}`);
      if (found !== undefined && found !== next) throw new ApplicationError("host-ambiguous", `More than one peer is registered as ${id}`);
      found = next;
    }
    if (found === undefined) throw new ApplicationError("host-unavailable", `No peer is configured for dependency host ${id}`);
    return found;
  }

  function assertAcyclic(name: string, request: ApplicationServiceRequest): void {
    const visiting = new Set<string>();
    const visited = new Set<string>();
    function visit(current: string): void {
      if (visiting.has(current)) throw new ApplicationError("dependency-cycle", `Application dependency cycle at ${current}`);
      if (visited.has(current)) return;
      visiting.add(current);
      const spec = current === name ? request : instances.get(current)?.request;
      for (const dependency of Object.values(spec?.dependencies ?? {})) {
        if (dependency.host === options.id) visit(dependency.name);
      }
      visiting.delete(current);
      visited.add(current);
    }
    visit(name);
  }

  async function releaseDependencies(instance: Instance): Promise<unknown[]> {
    const failures: unknown[] = [];
    const owner = reference(options.id, instance.request.name);
    for (let index = instance.dependencies.length - 1; index >= 0; index--) {
      const dependency = instance.dependencies[index]!;
      try {
        await dependency.host.release(dependency.reference.name, owner);
        instance.dependencies.splice(index, 1);
      } catch (error) { failures.push(error); }
    }
    return failures;
  }

  function closeCapability(instance: Instance, loaded = instance.loaded): Promise<void> {
    if (loaded === undefined) return Promise.resolve();
    instance.capabilityClosing ??= Promise.resolve().then(() => loaded.close());
    return instance.capabilityClosing;
  }

  function cleanup(instance: Instance): Promise<void> {
    if (instance.cleanup !== undefined) return instance.cleanup;
    instance.cleanup = (async () => {
      // Keep dependency leases until a cancelled acquisition or module factory has
      // actually stopped. Rejecting the observer's wait does not transfer ownership.
      await Promise.allSettled([...instance.acquisitions]);
      await instance.loading?.catch(() => undefined);
      await Promise.allSettled([...instance.active]);
      const failures: unknown[] = [];
      try { await closeCapability(instance); } catch (error) {
        if (!instance.capabilityErrorReported) failures.push(error);
        instance.capabilityErrorReported = true;
      }
      failures.push(...await releaseDependencies(instance));
      if (instance.dependencies.length === 0 && instances.get(instance.request.name) === instance) {
        instances.delete(instance.request.name);
      }
      if (failures.length > 0) throw new AggregateError(failures, `Cleaning application service ${instance.request.name} failed`);
    })().finally(() => {
      // A lost release response can be reconciled by an idempotent close retry.
      if (instance.dependencies.length > 0) delete instance.cleanup;
    });
    return instance.cleanup;
  }

  async function start(instance: Instance, signal?: AbortSignal): Promise<ApplicationServiceInfo> {
    const request = instance.request;
    const owner = reference(options.id, request.name);
    const abort = () => instance.lifetime.abort(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    try {
      throwIfAborted(instance.lifetime.signal);
      const boundResources: Record<string, unknown> = Object.create(null);
      for (const [alias, resource] of Object.entries(request.resources ?? {})) {
        if (!resources.has(resource)) throw new ApplicationError("resource-unavailable", `Resource ${resource} is not registered on ${options.id}`);
        boundResources[alias] = resources.get(resource);
      }
      const boundDependencies: Record<string, unknown> = Object.create(null);
      const acquired = new Map<string, { readonly host: ApplicationHost; readonly info: ApplicationServiceInfo }>();
      for (const [alias, dependency] of Object.entries(request.dependencies ?? {})) {
        throwIfAborted(instance.lifetime.signal);
        let binding = acquired.get(key(dependency));
        if (binding === undefined) {
          const destination = await untilApplicationAbort(peer(dependency.host), instance.lifetime.signal);
          const info = await untilApplicationAbort(destination.inspect(dependency.name), instance.lifetime.signal);
          if (info.host !== dependency.host || info.name !== dependency.name) throw new ApplicationError("service-mismatch", "Dependency inspection returned a different service");
          // Record the attempt first: a missing response does not prove that the
          // peer failed to retain it. Release is idempotent even if retain failed.
          instance.dependencies.push({ host: destination, reference: dependency });
          const retaining = Promise.resolve().then(() => {
            throwIfAborted(instance.lifetime.signal);
            return destination.retain(dependency.name, owner, { signal: instance.lifetime.signal });
          });
          instance.acquisitions.add(retaining);
          void retaining.finally(() => instance.acquisitions.delete(retaining)).catch(() => undefined);
          await untilApplicationAbort(retaining, instance.lifetime.signal);
          throwIfAborted(instance.lifetime.signal);
          binding = { host: destination, info };
          acquired.set(key(dependency), binding);
        }
        boundDependencies[alias] = dependency.host === options.id
          ? host.localInstance(dependency.name)
          : applicationDependency(binding.host, binding.info);
      }
      throwIfAborted(instance.lifetime.signal);
      const pending = Promise.resolve().then(() => {
        throwIfAborted(instance.lifetime.signal);
        return options.load({
        capability: request.capability,
        ...(request.release === undefined ? {} : { release: request.release }),
        ...(request.contractVersion === undefined ? {} : { contractVersion: request.contractVersion }),
      }, {
        signal: instance.lifetime.signal,
        resources: Object.freeze(boundResources),
        dependencies: Object.freeze(boundDependencies),
        ...(request.configuration === undefined ? {} : { configuration: request.configuration }),
        });
      });
      instance.loading = pending;
      void pending.then(loaded => { instance.loaded = loaded; }, () => undefined);
      instance.loaded = await untilApplicationAbort(pending, instance.lifetime.signal);
      throwIfAborted(instance.lifetime.signal);
      const parsed = parseApplicationServiceInfo({
        host: options.id, name: request.name, capability: request.capability,
        release: instance.loaded.release, contractVersion: instance.loaded.contractVersion,
        descriptor: instance.loaded.descriptor,
      });
      if (!parsed.ok) throw new ApplicationError("invalid-service", `${parsed.error.path}: ${parsed.error.message}`);
      if (parsed.value.descriptor.id !== request.capability ||
          (request.release !== undefined && parsed.value.release !== request.release) ||
          (request.contractVersion !== undefined && parsed.value.contractVersion !== request.contractVersion)) {
        throw new ApplicationError("service-mismatch", `Loader returned an incompatible service for ${request.name}`);
      }
      instance.info = Object.freeze(parsed.value);
      usedNames.add(request.name);
      return instance.info;
    } catch (error) {
      const cancelled = instance.lifetime.signal.aborted;
      instance.lifetime.abort(error);
      const rollback = cleanup(instance);
      if (cancelled) {
        // Retain the rollback record at the host, while the observer is released promptly.
        void rollback.catch(() => undefined);
        throw error;
      }
      try { await rollback; } catch (failure) {
        throw new AggregateError([error, failure], `Starting ${request.name} failed and cleanup reported errors`);
      }
      if (request.creation !== undefined) throw new ApplicationCreateNotSent(error);
      throw error;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }

  function closeInstance(name: string, instance: Instance): Promise<void> {
    if (instance.closing !== undefined) return instance.closing;
    if (instance.dependents.size > 0) {
      return Promise.reject(new ApplicationError("service-in-use", `${options.id}/${name} is required by ${[...instance.dependents].join(", ")}`));
    }
    instance.lifetime.abort(new ApplicationError("service-closed", `${options.id}/${name} is closing`));
    instance.closing = (async () => {
      await instance.opening.catch(() => undefined);
      await cleanup(instance);
    })().finally(() => {
      if (instance.dependencies.length > 0) delete instance.closing;
    });
    return instance.closing;
  }

  // Keep fences for the host's lifetime: cancellation can overtake a delayed create request.
  const cancelledCreations = new Set<string>();
  const creationKey = (name: string, creation: string) => `${name}/${creation}`;
  const host: LocalApplicationHost = {
    id: options.id,
    kind: "local",
    get resources() { return Object.freeze([...resources.keys()].sort()); },
    registerResource(name, value) {
      openHost();
      reference(options.id, name);
      if (resources.has(name)) throw new ApplicationError("resource-exists", `Resource ${name} is already registered on ${options.id}`);
      resources.set(name, value);
    },
    connect(resolve) {
      openHost();
      connectors.add(resolve);
      return () => { connectors.delete(resolve); };
    },
    async create(value, callOptions = {}) {
      const parsed = parseApplicationServiceRequest(value);
      if (!parsed.ok) throw new ApplicationError("invalid-service", `${parsed.error.path}: ${parsed.error.message}`);
      const request = parsed.value;
      createBeforeDispatch(request.creation !== undefined, () => {
        openHost();
        throwIfAborted(callOptions.signal);
        if (request.creation !== undefined && cancelledCreations.has(creationKey(request.name, request.creation))) {
          throw new ApplicationError("service-closed", `${options.id}/${request.name} creation was cancelled`);
        }
        if (instances.has(request.name) || usedNames.has(request.name)) {
          throw new ApplicationError("service-exists", `${options.id}/${request.name} has already been used; choose a new instance name`);
        }
        assertAcyclic(request.name, request);
      });
      const instance: Instance = {
        request, lifetime: new AbortController(), dependents: new Set(), dependencies: [], active: new Set(), acquisitions: new Set(),
        opening: Promise.resolve().then(() => start(instance, callOptions.signal)),
      };
      instances.set(request.name, instance);
      return instance.opening;
    },
    async cancelCreate(name, creation) {
      reference(options.id, name);
      cancelledCreations.add(creationKey(name, creation));
      const instance = instances.get(name);
      if (instance?.request.creation === creation) await closeInstance(name, instance);
    },
    async inspect(name) {
      const instance = find(name);
      if (instance.lifetime.signal.aborted) throw new ApplicationError("service-closed", `${options.id}/${name} is closing`);
      return instance.opening;
    },
    localInstance(name) {
      const instance = find(name);
      if (instance.info === undefined) throw new ApplicationError("service-starting", `${options.id}/${name} is still starting`);
      if (instance.lifetime.signal.aborted) throw new ApplicationError("service-closed", `${options.id}/${name} is closing`);
      return instance.loaded?.instance;
    },
    async invoke(name, verb, input, callOptions = {}) {
      throwIfAborted(callOptions.signal);
      const instance = find(name);
      const info = await untilApplicationAbort(instance.opening, callOptions.signal);
      if (instance.lifetime.signal.aborted) throw new ApplicationError("service-closed", `${options.id}/${name} is closing`);
      const descriptor = info.descriptor.verbs.find(item => item.name === verb);
      if (descriptor === undefined) throw new ApplicationError("unknown-verb", `${info.capability} has no ${verb} verb`);
      const parsed = validateAgainstSchema(descriptor.input, input);
      if (!parsed.ok) throw new ApplicationError("invalid-input", `${parsed.error.path}: ${parsed.error.message}`);
      const signal = callOptions.signal === undefined ? instance.lifetime.signal : AbortSignal.any([instance.lifetime.signal, callOptions.signal]);
      const loaded = instance.loaded;
      if (loaded === undefined) throw new ApplicationError("service-missing", `${options.id}/${name} has no capability instance`);
      const work = Promise.resolve().then(() => {
        throwIfAborted(signal);
        return loaded.invoke(verb, parsed.value, { signal });
      }).then(output => {
        const checked = validateAgainstSchema(descriptor.output, output);
        if (!checked.ok) throw new ApplicationError("invalid-output", `${checked.error.path}: ${checked.error.message}`);
        return checked.value;
      });
      instance.active.add(work);
      void work.finally(() => instance.active.delete(work)).catch(() => undefined);
      return untilApplicationAbort(work, signal);
    },
    async retain(name, owner, callOptions = {}) {
      openHost();
      throwIfAborted(callOptions.signal);
      reference(owner.host, owner.name);
      const instance = find(name);
      await untilApplicationAbort(instance.opening, callOptions.signal);
      throwIfAborted(callOptions.signal);
      if (instance.lifetime.signal.aborted) throw new ApplicationError("service-closed", `${options.id}/${name} is closing`);
      instance.dependents.add(key(owner));
    },
    async release(name, owner, callOptions = {}) {
      throwIfAborted(callOptions.signal);
      reference(options.id, name);
      reference(owner.host, owner.name);
      const instance = instances.get(name);
      if (instance === undefined) return;
      // A retain already waiting for startup must settle before its rollback removes
      // the owner. Cancellation may reach a remote server after the release request.
      await instance.opening.catch(() => undefined);
      throwIfAborted(callOptions.signal);
      instance.dependents.delete(key(owner));
    },
    async close(name) {
      reference(options.id, name);
      const instance = instances.get(name);
      if (instance === undefined) return;
      return closeInstance(name, instance);
    },
    dispose() {
      if (disposal !== undefined) return disposal;
      for (const instance of instances.values()) {
        if ([...instance.dependents].some(owner => !owner.startsWith(`${options.id}/`))) {
          return Promise.reject(new ApplicationError("host-in-use", `${options.id} still has services retained by other hosts`));
        }
      }
      disposed = true;
      disposal = (async () => {
        const failures: unknown[] = [];
        const attempted = new Set<Instance>();
        // Do not tear down a dependency before a service whose cleanup can still use it.
        while (instances.size > 0) {
          const leaves = [...instances].filter(([, instance]) => instance.dependents.size === 0 && !attempted.has(instance));
          if (leaves.length === 0) {
            failures.push(new ApplicationError("host-in-use", `${options.id} still has services retained by other hosts`));
            break;
          }
          for (const [name, instance] of leaves.reverse()) {
            attempted.add(instance);
            try { await closeInstance(name, instance); } catch (error) { failures.push(error); }
          }
        }
        connectors.clear();
        if (failures.length > 0) throw new AggregateError(failures, `Disposing application host ${options.id} failed`);
      })().finally(() => {
        if (instances.size > 0) { disposed = false; disposal = undefined; }
      });
      return disposal;
    },
  };
  for (const [name, value] of Object.entries(options.resources ?? {})) host.registerResource(name, value);
  return host;
}
