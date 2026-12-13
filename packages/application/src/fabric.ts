import { randomUUID } from "node:crypto";
import { untilAbort } from "@fabric/client/abort";
import {
  parseApplicationServiceInfo,
  parseApplicationServiceReference,
  parseApplicationServiceRequest,
} from "@fabric/contract/application";
import { applicationVerb, isApplicationContract, type ApplicationContract } from "./contract.ts";
import { ApplicationCreateNotSent, ApplicationError } from "./errors.ts";
import type {
  ApplicationCallOptions,
  ApplicationFabric,
  ApplicationFabricOptions,
  ApplicationHost,
  ApplicationPlacement,
  ApplicationServiceHandle,
  ApplicationServiceInfo,
  ApplicationServiceReference,
  ContractServiceDefinition,
  LocalApplicationHost,
  TypedServiceHandle,
} from "./types.ts";

interface ManagedService {
  readonly name: string;
  readonly definition: ContractServiceDefinition<ApplicationContract>;
  readonly contract: ApplicationContract;
  readonly lifetime: AbortController;
  opening: Promise<ApplicationServiceInfo>;
  info?: ApplicationServiceInfo;
  placementHost?: string;
  ownedHost?: ApplicationHost;
  uncertainCreate?: { readonly host: ApplicationHost; readonly creation: string };
  dependencies: readonly ApplicationServiceReference[];
  closing?: Promise<void>;
}

const reservedHandleNames = new Set(["invoke", "close", "detach", "info", "local", "then"]);

function local(host: ApplicationHost): host is LocalApplicationHost {
  return host.kind === "local" && "localInstance" in host && typeof host.localInstance === "function" &&
    "connect" in host && typeof host.connect === "function";
}

function same(left: ApplicationServiceReference, right: ApplicationServiceReference): boolean {
  return left.host === right.host && left.name === right.name;
}

function ref(value: ApplicationServiceReference): ApplicationServiceReference {
  const parsed = parseApplicationServiceReference(value);
  if (!parsed.ok) throw new ApplicationError("invalid-reference", `${parsed.error.path}: ${parsed.error.message}`);
  return parsed.value;
}

function snapshotDefinition<C extends ApplicationContract>(definition: ContractServiceDefinition<C>): ContractServiceDefinition<C> {
  // Validate/copy JSON and resource bindings now, before placement or dependency lookup can await.
  // Managed dependency names are intentionally resolved later, so they are not part of this request yet.
  const { name, contract, release, configuration, resources, dependencies, placement } = definition;
  const parsed = parseApplicationServiceRequest({
    name, capability: contract.id, contractVersion: contract.version,
    ...(release === undefined ? {} : { release }),
    ...(configuration === undefined ? {} : { configuration }),
    ...(resources === undefined ? {} : { resources }),
  });
  if (!parsed.ok) throw new ApplicationError("invalid-service", `${parsed.error.path}: ${parsed.error.message}`);
  const placed = placement === undefined ? undefined : { ...placement };
  if (placed?.with !== undefined && typeof placed.with !== "string") {
    // Keep all placement keys, so validation still refuses ambiguous placements.
    Object.assign(placed, { with: ref(placed.with) });
  }
  return {
    name, contract,
    ...(parsed.value.release === undefined ? {} : { release: parsed.value.release }),
    ...(parsed.value.configuration === undefined ? {} : { configuration: parsed.value.configuration }),
    ...(parsed.value.resources === undefined ? {} : { resources: parsed.value.resources }),
    ...(placed === undefined ? {} : { placement: placed }),
    ...(dependencies === undefined ? {} : { dependencies: Object.fromEntries(Object.entries(dependencies).map(([alias, target]) =>
      [alias, typeof target === "string" ? target : ref(target)])) }),
  };
}

export function createApplicationFabric(options: ApplicationFabricOptions = {}): ApplicationFabric {
  const hosts = new Map<string, ApplicationHost>();
  const services = new Map<string, ManagedService>();
  const disconnect: (() => void)[] = [];
  const observers = new Set<() => void>();
  let disposed = false;
  let disposal: Promise<void> | undefined;

  function running(): void {
    if (disposed) throw new ApplicationError("fabric-closed", "This application fabric is closed");
  }

  function hostFor(id: string): ApplicationHost {
    const host = hosts.get(id);
    if (host === undefined) throw new ApplicationError("host-unavailable", `Application host ${id} is not registered`);
    return host;
  }

  async function resolveReference(value: string | ApplicationServiceReference): Promise<ApplicationServiceReference> {
    if (typeof value !== "string") return ref(value);
    const service = services.get(value);
    if (service === undefined) throw new ApplicationError("service-missing", `No application service named ${value} belongs to this fabric`);
    const info = await service.opening;
    return { host: info.host, name: info.name };
  }

  async function placement(value?: ApplicationPlacement): Promise<ApplicationHost> {
    if (value === undefined) {
      if (hosts.size !== 1) throw new ApplicationError("placement-required", "Choose a host, a resource owner, or a colocated service");
      const only = hosts.values().next().value;
      if (only === undefined) throw new ApplicationError("host-unavailable", "No application hosts are registered");
      return only;
    }
    const keys = Object.keys(value);
    if (keys.length !== 1) throw new ApplicationError("invalid-placement", "Placement must choose exactly one of host, near, or with");
    if ("host" in value && typeof value.host === "string") return hostFor(ref({ host: value.host, name: "placement" }).host);
    if ("near" in value && typeof value.near === "string") {
      ref({ host: "resource", name: value.near });
      const eligible = [...hosts.values()].filter(host => host.resources.includes(value.near));
      if (eligible.length !== 1) {
        throw new ApplicationError(eligible.length === 0 ? "resource-unavailable" : "resource-ambiguous",
          `Resource ${value.near} has ${eligible.length} registered owners; placement needs exactly one`);
      }
      return eligible[0]!;
    }
    if ("with" in value && value.with !== undefined) {
      const source = await resolveReference(value.with);
      const host = hostFor(source.host);
      const info = await host.inspect(source.name);
      if (!same(info, source)) throw new ApplicationError("service-mismatch", "Colocation inspection returned another service");
      return host;
    }
    throw new ApplicationError("invalid-placement", "Placement must choose host, near, or with");
  }

  function plannedHost(service: ManagedService, visited = new Set<string>()): string | undefined {
    if (service.info !== undefined) return service.info.host;
    if (service.placementHost !== undefined) return service.placementHost;
    if (visited.has(service.name)) return undefined;
    visited.add(service.name);
    const value = service.definition.placement;
    if (value === undefined) return hosts.size === 1 ? hosts.keys().next().value : undefined;
    if (Object.keys(value).length !== 1) return undefined;
    if ("host" in value && typeof value.host === "string") return hosts.has(value.host) ? value.host : undefined;
    if ("near" in value && typeof value.near === "string") {
      const eligible = [...hosts.values()].filter(host => host.resources.includes(value.near));
      return eligible.length === 1 ? eligible[0]!.id : undefined;
    }
    if ("with" in value && value.with !== undefined) {
      if (typeof value.with !== "string") {
        const target = ref(value.with);
        return hosts.has(target.host) ? target.host : undefined;
      }
      const target = services.get(value.with);
      return target === undefined ? undefined : plannedHost(target, visited);
    }
    return undefined;
  }

  function assertAcyclic(name: string): void {
    const visiting = new Set<string>();
    const visited = new Set<string>();
    function managedName(value: string | ApplicationServiceReference): string | undefined {
      if (typeof value === "string") return value;
      const target = ref(value);
      const service = services.get(target.name);
      // An explicit reference can name an unrelated service on another host.
      return service !== undefined && plannedHost(service) === target.host ? target.name : undefined;
    }
    function visit(current: string): void {
      if (visiting.has(current)) throw new ApplicationError("dependency-cycle", `Application dependency cycle at ${current}`);
      if (visited.has(current)) return;
      visiting.add(current);
      const definition = services.get(current)?.definition;
      for (const dependency of Object.values(definition?.dependencies ?? {})) {
        const target = managedName(dependency);
        if (target !== undefined) visit(target);
      }
      if (definition?.placement?.with !== undefined) {
        const target = managedName(definition.placement.with);
        if (target !== undefined) visit(target);
      }
      visiting.delete(current);
      visited.add(current);
    }
    visit(name);
  }

  function checkedInfo(value: unknown, expected: ApplicationServiceReference): ApplicationServiceInfo {
    const parsed = parseApplicationServiceInfo(value);
    if (!parsed.ok) throw new ApplicationError("invalid-service", `${parsed.error.path}: ${parsed.error.message}`);
    if (!same(parsed.value, expected)) throw new ApplicationError("service-mismatch", "Host returned a different application service");
    return Object.freeze(parsed.value);
  }

  function bindVerbs(handle: ApplicationServiceHandle, contract: ApplicationContract): void {
    for (const name of Object.keys(contract.verbs)) {
      if (reservedHandleNames.has(name)) continue;
      const verb = applicationVerb(contract, name);
      if (verb === undefined) continue;
      Object.defineProperty(handle, name, {
        enumerable: true,
        writable: false,
        configurable: false,
        value(input: unknown, options?: ApplicationCallOptions) {
          return Promise.resolve().then(() => {
            verb.input.decode(input, "invalid-input");
            return handle.invoke(name, input, options);
          }).then(output => verb.output.decode(output, "invalid-output"));
        },
      });
    }
  }

  function assertContract(contract: ApplicationContract, info: ApplicationServiceInfo, name: string): void {
    if (info.capability !== contract.id || info.contractVersion !== contract.version || !contract.accepts(info.descriptor)) {
      throw new ApplicationError("contract-mismatch", `${name} opened ${info.capability} version ${info.contractVersion}, which does not match contract ${contract.id} version ${contract.version}.`);
    }
  }

  function observer(info: ApplicationServiceInfo, contract: ApplicationContract): ApplicationServiceHandle {
    running();
    let detached = false;
    let closing: Promise<void> | undefined;
    const detach = () => { detached = true; observers.delete(detach); };
    observers.add(detach);
    const host = hostFor(info.host);
    const handle: ApplicationServiceHandle = {
      info,
      get local() {
        if (detached) throw new ApplicationError("observer-detached", `Observer for ${info.host}/${info.name} is detached`);
        return local(host) ? host.localInstance(info.name) : undefined;
      },
      invoke(verb, input, callOptions) {
        if (detached) return Promise.reject(new ApplicationError("observer-detached", `Observer for ${info.host}/${info.name} is detached`));
        return host.invoke(info.name, verb, input, callOptions);
      },
      close() {
        if (closing !== undefined) return closing;
        if (detached) return Promise.reject(new ApplicationError("observer-detached", `Observer for ${info.host}/${info.name} is detached`));
        closing = (async () => {
          const owned = services.get(info.name);
          if (owned?.info !== undefined && same(owned.info, info)) await closeManaged(owned);
          else await host.close(info.name);
          detach();
        })().catch(error => { closing = undefined; throw error; });
        return closing;
      },
      detach,
    };
    bindVerbs(handle, contract);
    return handle;
  }

  async function start(service: ManagedService, callOptions: ApplicationCallOptions): Promise<ApplicationServiceInfo> {
    const definition = service.definition;
    const signal = callOptions.signal === undefined ? service.lifetime.signal : AbortSignal.any([service.lifetime.signal, callOptions.signal]);
    signal.throwIfAborted();
    assertAcyclic(definition.name);
    const host = await untilAbort(() => placement(definition.placement), signal);
    service.placementHost = host.id;
    assertAcyclic(definition.name);
    const dependencies: Record<string, ApplicationServiceReference> = Object.create(null);
    for (const [alias, dependency] of Object.entries(definition.dependencies ?? {})) {
      dependencies[alias] = await untilAbort(() => resolveReference(dependency), signal);
      if (same(dependencies[alias]!, { host: host.id, name: definition.name })) {
        throw new ApplicationError("dependency-cycle", `${definition.name} cannot depend on itself`);
      }
    }
    service.dependencies = Object.values(dependencies);
    for (const resource of Object.values(definition.resources ?? {})) {
      if (!host.resources.includes(resource)) throw new ApplicationError("resource-unavailable", `Resource ${resource} does not belong to host ${host.id}`);
    }
    const creation = randomUUID();
    const parsed = parseApplicationServiceRequest({
      name: definition.name,
      capability: service.contract.id,
      creation,
      ...(definition.release === undefined ? {} : { release: definition.release }),
      contractVersion: service.contract.version,
      ...(definition.configuration === undefined ? {} : { configuration: definition.configuration }),
      ...(definition.resources === undefined ? {} : { resources: definition.resources }),
      dependencies,
    });
    if (!parsed.ok) throw new ApplicationError("invalid-service", `${parsed.error.path}: ${parsed.error.message}`);
    signal.throwIfAborted();
    service.uncertainCreate = { host, creation };
    let created: ApplicationServiceInfo;
    try {
      created = await host.create(parsed.value, { signal });
      delete service.uncertainCreate;
    } catch (error) {
      if (error instanceof ApplicationCreateNotSent) {
        delete service.uncertainCreate;
        throw error.cause;
      }
      throw error;
    }
    service.ownedHost = host;
    let info: ApplicationServiceInfo;
    try {
      info = checkedInfo(created, { host: host.id, name: definition.name });
      if (definition.release !== undefined && info.release !== definition.release) {
        throw new ApplicationError("service-mismatch", `Host returned an incompatible instance for ${definition.name}`);
      }
      assertContract(service.contract, info, definition.name);
      signal.throwIfAborted();
    } catch (error) {
      // create confirmed success, so cleanup names the service we submitted, not response-controlled data.
      try {
        await host.close(definition.name);
        delete service.ownedHost;
      } catch (cleanup) { throw new AggregateError([error, cleanup], "Application startup cleanup failed"); }
      throw error;
    }
    service.info = info;
    return info;
  }

  function dependents(service: ManagedService): ManagedService[] {
    if (service.info === undefined) return [];
    return [...services.values()].filter(candidate => candidate !== service && candidate.dependencies.some(dependency => same(dependency, service.info!)));
  }

  function closeManaged(service: ManagedService, cascade = false): Promise<void> {
    if (service.closing !== undefined) return service.closing;
    const requiredBy = dependents(service);
    if (requiredBy.length > 0 && !cascade) {
      return Promise.reject(new ApplicationError("service-in-use", `${service.name} is required by ${requiredBy.map(item => item.name).join(", ")}`));
    }
    service.lifetime.abort(new ApplicationError("service-closed", `${service.name} is closing`));
    service.closing = (async () => {
      const failures: unknown[] = [];
      for (const dependent of requiredBy.reverse()) {
        try { await closeManaged(dependent, true); } catch (error) { failures.push(error); }
      }
      await service.opening.catch(() => undefined);
      if (service.uncertainCreate !== undefined) {
        const { host, creation } = service.uncertainCreate;
        try {
          if (host.cancelCreate === undefined) throw new ApplicationError("create-unresolved",
            `Ownership of ${host.id}/${service.name} is uncertain and this host cannot reconcile creation ${creation}`);
          await host.cancelCreate(service.name, creation);
          delete service.uncertainCreate;
        } catch (error) {
          failures.push(new AggregateError([error], `Ownership of ${host.id}/${service.name} is unresolved`));
        }
      }
      if (service.ownedHost !== undefined) {
        try {
          await service.ownedHost.close(service.name);
          delete service.ownedHost;
        } catch (error) { failures.push(error); }
      }
      // Keep ownership on a failed close so a caller can resolve external dependencies and retry.
      if (failures.length > 0) {
        delete service.closing;
        throw new AggregateError(failures, `Closing application service ${service.name} failed`);
      }
      if (services.get(service.name) === service) services.delete(service.name);
    })();
    return service.closing;
  }

  async function createService<C extends ApplicationContract>(
    definition: ContractServiceDefinition<C>,
    callOptions: ApplicationCallOptions = {},
  ): Promise<TypedServiceHandle<C>> {
    running();
    callOptions.signal?.throwIfAborted();
    ref({ host: "service", name: definition.name });
    if (!isApplicationContract(definition.contract)) {
      throw new ApplicationError("invalid-contract", "A service contract must be built with capability().");
    }
    const snapshot = snapshotDefinition(definition);
    if (services.has(snapshot.name)) throw new ApplicationError("service-exists", `Application service ${snapshot.name} already belongs to this fabric`);
    const service: ManagedService = {
      name: snapshot.name,
      definition: snapshot,
      contract: snapshot.contract,
      lifetime: new AbortController(),
      dependencies: [],
      opening: Promise.resolve().then(() => start(service, callOptions)),
    };
    services.set(service.name, service);
    try { return observer(await service.opening, service.contract) as TypedServiceHandle<C>; }
    catch (error) {
      if (!service.ownedHost && !service.uncertainCreate && services.get(service.name) === service) services.delete(service.name);
      throw error;
    }
  }

  async function attachService<C extends ApplicationContract>(reference: ApplicationServiceReference, contract: C): Promise<TypedServiceHandle<C>> {
    running();
    if (!isApplicationContract(contract)) {
      throw new ApplicationError("invalid-contract", "Attach needs a contract built with capability().");
    }
    const target = ref(reference);
    const info = checkedInfo(await hostFor(target.host).inspect(target.name), target);
    assertContract(contract, info, target.name);
    return observer(info, contract) as TypedServiceHandle<C>;
  }

  const fabric: ApplicationFabric = {
    registerHost(host) {
      running();
      ref({ host: host.id, name: "host" });
      if (hosts.has(host.id)) throw new ApplicationError("host-exists", `Application host ${host.id} is already registered`);
      hosts.set(host.id, host);
      if (local(host)) disconnect.push(host.connect(id => hosts.get(id)));
    },
    listHosts() {
      return [...hosts.values()].map(host => ({ id: host.id, kind: host.kind, resources: [...host.resources] }));
    },
    list() {
      return [...services.values()].flatMap(service => service.info === undefined ? [] : [service.info]);
    },
    create: createService,
    attach: attachService,
    async close(name, closeOptions = {}) {
      const service = services.get(name);
      if (service === undefined) throw new ApplicationError("service-missing", `Application service ${name} does not belong to this fabric`);
      return closeManaged(service, closeOptions.cascade ?? false);
    },
    dispose() {
      if (disposal !== undefined) return disposal;
      disposed = true;
      disposal = (async () => {
        const failures: unknown[] = [];
        // Cancel startup before waiting for it, including a release that has not arrived.
        for (const service of services.values()) {
          if (service.info === undefined) service.lifetime.abort(new ApplicationError("fabric-closed", "The application fabric is closing"));
        }
        for (const service of [...services.values()].reverse()) {
          try { await closeManaged(service, true); } catch (error) { failures.push(error); }
        }
        for (const detach of [...observers]) detach();
        for (const remove of disconnect.splice(0)) remove();
        if (failures.length > 0) throw new AggregateError(failures, "Closing the application fabric failed");
      })().finally(() => { if (services.size > 0) disposal = undefined; });
      return disposal;
    },
    [Symbol.asyncDispose]() { return fabric.dispose(); },
  };
  for (const host of options.hosts ?? []) fabric.registerHost(host);
  return fabric;
}
