import {
  exportNameAt,
  exportSnapshotAt,
  filesystemPathAt,
  guestArchitectureAt,
  jobIdAt,
  providerIdAt,
  publisherIdAt,
  releaseNameAt,
  sha256At,
  workspaceNameAt,
} from "./identifiers.ts";
import { guestRootOfferAt } from "./guest-root.ts";
import { parseBackendAt } from "./jobs.ts";
import {
  arrayAt,
  booleanAt,
  checkJsonData,
  child,
  dictionary,
  fail,
  requiredAt,
  jsonParser,
  literalAt,
  numberAt,
  ok,
  onlyFields,
  optionalStringField,
  recordAt,
  stringArrayAt,
  stringAt,
  textWithoutNulAt,
} from "./validation.ts";
import type {
  ArtifactCapability,
  ArtifactManifest,
  ArtifactTask,
  Backend,
  CapabilityDescriptor,
  CapabilityVerb,
  JsonSchema,
  JsonValue,
  MountGrant,
  Offer,
  ParseResult,
  ProviderCapabilities,
  PublishedRelease,
} from "./types.ts";

export const MAX_PUBLISHED_RELEASES = 16;
export const MAX_PUBLISHED_CAPABILITIES_PER_RELEASE = 64;
export const MAX_PUBLISHED_CAPABILITIES = 256;
export const MAX_PUBLISHED_RELEASES_JSON_BYTES = 32 * 1024;

function capabilityIdAt(value: unknown, path: string): ParseResult<string> {
  const id = textWithoutNulAt(value, path, true);
  if (!id.ok) return id;
  if (!/^[A-Za-z][A-Za-z0-9._-]{0,127}$/.test(id.value)) {
    return fail(path, "invalid-value", "Expected a safe capability id of at most 128 characters.");
  }
  return id;
}

function parseUnavailable(value: unknown, path: string): ParseResult<ProviderCapabilities["unavailable"]> {
  const array = arrayAt(value, path);
  if (!array.ok) return array;
  const result: {
    kind: Backend["kind"];
    why: string;
    fix?: string;
  }[] = [];
  const seen = new Set<Backend["kind"]>();
  for (const [index, item] of array.value.entries()) {
    const itemPath = child(path, index);
    const record = recordAt(item, itemPath);
    if (!record.ok) return record;
    const unexpected = onlyFields(record.value, ["kind", "why", "fix"], itemPath);
    if (unexpected) return unexpected;
    const kind = requiredAt(record.value, "kind", itemPath, (item, at) => literalAt(item, ["native-vm", "wasm", "process"] as const, at));
    if (!kind.ok) return kind;
    if (seen.has(kind.value)) return fail(child(itemPath, "kind"), "invalid-value", "Unavailable backend kinds must be unique.");
    seen.add(kind.value);
    const why = requiredAt(record.value, "why", itemPath, (item, at) => stringAt(item, at, true));
    if (!why.ok) return why;
    const fix = optionalStringField(record.value, "fix", itemPath);
    if (!fix.ok) return fix;
    result.push({ kind: kind.value, why: why.value, ...(fix.value === undefined ? {} : { fix: fix.value }) });
  }
  return ok(result);
}

export function parseArtifactTask(value: unknown): ParseResult<ArtifactTask> {
  const data = checkJsonData(value);
  return data.ok ? artifactTaskAt(data.value, "$") : data;
}

function artifactTaskAt(value: unknown, path: string): ParseResult<ArtifactTask> {
  const record = recordAt(value, path);
  if (!record.ok) return record;
  const fields = record.value;
  const unexpected = onlyFields(fields, ["description", "inputs", "requires", "cpus", "memoryMiB", "image", "files", "execution"], path);
  if (unexpected) return unexpected;
  const task: { -readonly [K in keyof ArtifactTask]: ArtifactTask[K] } = {};
  if (Object.hasOwn(fields, "description")) {
    const at = child(path, "description");
    const description = stringAt(fields.description, at, true, 512);
    if (!description.ok) return description;
    if (!description.value.trim() || /\p{Cc}/u.test(description.value)) {
      return fail(at, "invalid-value", "Expected a description without control characters.");
    }
    task.description = description.value;
  }
  if (Object.hasOwn(fields, "inputs")) {
    const at = child(path, "inputs");
    const spec = recordAt(fields.inputs, at);
    if (!spec.ok) return spec;
    const keys = Object.keys(spec.value).sort();
    if (!keys.length || keys.length > 32) return fail(at, "invalid-value", "Expected 1 to 32 named inputs.");
    const inputs: Record<string, "string" | "integer" | "boolean"> = {};
    for (const key of keys) {
      if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(key) || Object.hasOwn(Object.prototype, key)) {
        return fail(child(at, key), "invalid-value", "Expected an input name such as dataset.");
      }
      const type = literalAt(spec.value[key], ["string", "integer", "boolean"], child(at, key));
      if (!type.ok) return type;
      inputs[key] = type.value;
    }
    task.inputs = inputs;
  }
  if (Object.hasOwn(fields, "requires")) {
    const at = child(path, "requires");
    const requires = stringArrayAt(fields.requires, at);
    if (!requires.ok) return requires;
    if (!requires.value.length || requires.value.length > 16) return fail(at, "invalid-value", "Expected 1 to 16 requirement terms.");
    for (const [index, term] of requires.value.entries()) {
      if (term.length > 64 || !/^[A-Za-z][A-Za-z0-9_-]*(?:=[A-Za-z0-9][A-Za-z0-9_-]*)?$/.test(term)) {
        return fail(child(at, index), "invalid-value", "Expected a requirement term such as arm or host=linux.");
      }
    }
    task.requires = requires.value;
  }
  for (const key of ["cpus", "memoryMiB"] as const) {
    if (!Object.hasOwn(fields, key)) continue;
    const count = numberAt(fields[key], child(path, key), { integer: true, minimum: key === "cpus" ? 1 : 64 });
    if (!count.ok) return count;
    task[key] = count.value;
  }
  if (Object.hasOwn(fields, "image")) {
    const at = child(path, "image");
    const image = stringAt(fields.image, at, true, 512);
    if (!image.ok) return image;
    if (/^-|[\s\p{Cc}]/u.test(image.value)) return fail(at, "invalid-value", "Expected an image reference.");
    task.image = image.value;
  }
  if (Object.hasOwn(fields, "files")) {
    const files = literalAt(fields.files, ["project"], child(path, "files"));
    if (!files.ok) return files;
    task.files = files.value;
  }
  if (Object.hasOwn(fields, "execution")) {
    const execution = literalAt(fields.execution, ["guest", "workspace", "span"], child(path, "execution"));
    if (!execution.ok) return execution;
    task.execution = execution.value;
  }
  return ok(nullPrototype(task));
}

function parseArtifactCapabilityAt(value: unknown, path: string, id: string): ParseResult<ArtifactCapability> {
  const capability = recordAt(value, path);
  if (!capability.ok) return capability;
  const unexpectedCapability = onlyFields(capability.value, ["expose", "contract", "task", "descriptor"], path);
  if (unexpectedCapability) return unexpectedCapability;
  const expose = requiredAt(capability.value, "expose", path, (item, at) => textWithoutNulAt(item, at, true));
  if (!expose.ok) return expose;
  if (
    expose.value.length > 256 ||
    !/^\.\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(expose.value) ||
    expose.value.slice(2).split("/").some((segment) => segment === "." || segment === "..")
  ) {
    return fail(child(path, "expose"), "invalid-value", "Expected a normalized Module Federation expose name.");
  }
  const contract = requiredAt(capability.value, "contract", path, (item, at) => numberAt(item, at, { integer: true, minimum: 1 }));
  if (!contract.ok) return contract;
  const mapping = { expose: expose.value, contract: contract.value };
  if (Object.hasOwn(capability.value, "descriptor")) {
    const at = child(path, "descriptor");
    if (Object.hasOwn(capability.value, "task")) {
      return fail(at, "invalid-value", "A capability cannot declare both a descriptor and a task.");
    }
    const descriptor = capabilityDescriptorAt(capability.value.descriptor, at);
    if (!descriptor.ok) return descriptor;
    if (descriptor.value.id !== id) return fail(child(at, "id"), "invalid-value", "Descriptor id must match the capability id.");
    if (descriptor.value.contract !== contract.value) {
      return fail(child(at, "contract"), "invalid-value", "Descriptor contract must match the capability contract.");
    }
    return ok(nullPrototype({ ...mapping, descriptor: descriptor.value }));
  }
  if (!Object.hasOwn(capability.value, "task")) return ok(nullPrototype(mapping));
  const task = artifactTaskAt(capability.value.task, child(path, "task"));
  return task.ok ? ok(nullPrototype({ ...mapping, task: task.value })) : task;
}

function parseArtifactCapabilities(value: unknown, path: string): ParseResult<ArtifactManifest["capabilities"]> {
  const capabilitiesRecord = recordAt(value, path);
  if (!capabilitiesRecord.ok) return capabilitiesRecord;
  const entries: [string, ArtifactCapability][] = [];
  for (const id of Object.keys(capabilitiesRecord.value)) {
    const capabilityPath = child(path, id);
    const parsedId = capabilityIdAt(id, capabilityPath);
    if (!parsedId.ok) return parsedId;
    const capability = parseArtifactCapabilityAt(capabilitiesRecord.value[id], capabilityPath, parsedId.value);
    if (!capability.ok) return capability;
    entries.push([id, capability.value]);
  }
  return ok(dictionary(entries));
}

export function parsePublishedReleases(value: unknown): ParseResult<readonly PublishedRelease[]> {
  const data = checkJsonData(value);
  return data.ok ? publishedReleasesAt(data.value, "$") : data;
}

function publishedReleasesAt(value: unknown, path: string): ParseResult<readonly PublishedRelease[]> {
  const array = arrayAt(value, path);
  if (!array.ok) return array;
  if (array.value.length > MAX_PUBLISHED_RELEASES) {
    return fail(path, "invalid-value", `At most ${MAX_PUBLISHED_RELEASES} published releases can be advertised.`);
  }
  const releases: PublishedRelease[] = [];
  const digests = new Set<string>();
  let capabilityCount = 0;
  for (const [index, item] of array.value.entries()) {
    const releasePath = child(path, index);
    const record = recordAt(item, releasePath);
    if (!record.ok) return record;
    const unexpected = onlyFields(record.value, ["publisher", "artifactManifest", "capabilities"], releasePath);
    if (unexpected) return unexpected;
    const publisher = requiredAt(record.value, "publisher", releasePath, publisherIdAt);
    if (!publisher.ok) return publisher;
    const artifactManifest = requiredAt(record.value, "artifactManifest", releasePath, sha256At);
    if (!artifactManifest.ok) return artifactManifest;
    if (digests.has(artifactManifest.value)) {
      return fail(child(releasePath, "artifactManifest"), "invalid-value", "Published release digests must be unique.");
    }
    digests.add(artifactManifest.value);
    const capabilitiesPath = child(releasePath, "capabilities");
    const capabilities = requiredAt(record.value, "capabilities", releasePath, parseArtifactCapabilities);
    if (!capabilities.ok) return capabilities;
    const count = Object.keys(capabilities.value).length;
    if (count > MAX_PUBLISHED_CAPABILITIES_PER_RELEASE) {
      return fail(capabilitiesPath, "invalid-value", `A published release can advertise at most ${MAX_PUBLISHED_CAPABILITIES_PER_RELEASE} capabilities.`);
    }
    capabilityCount += count;
    if (capabilityCount > MAX_PUBLISHED_CAPABILITIES) {
      return fail(capabilitiesPath, "invalid-value", `Published releases can advertise at most ${MAX_PUBLISHED_CAPABILITIES} capabilities.`);
    }
    releases.push({ publisher: publisher.value, artifactManifest: artifactManifest.value, capabilities: capabilities.value });
  }
  const byteLength = new TextEncoder().encode(JSON.stringify(releases)).byteLength;
  if (byteLength > MAX_PUBLISHED_RELEASES_JSON_BYTES) {
    return fail(path, "invalid-value", `Published release summaries must fit in ${MAX_PUBLISHED_RELEASES_JSON_BYTES} UTF-8 bytes.`);
  }
  return ok(releases);
}

export function parseProviderCapabilities(value: unknown): ParseResult<ProviderCapabilities> {
  const path = "$";
  const data = checkJsonData(value);
  if (!data.ok) return data;
  const record = recordAt(data.value, path);
  if (!record.ok) return record;
  const unexpected = onlyFields(
    record.value,
    ["schema", "id", "name", "host", "platform", "architecture", "release", "publishedReleases", "backends", "unavailable", "directNetworking", "nativeNetworkRefusal", "nativeAdmissionRefusal", "limits", "workspaces"],
    path,
  );
  if (unexpected) return unexpected;

  const schema = requiredAt(record.value, "schema", path, (item, at) => literalAt(item, [1] as const, at));
  if (!schema.ok) return schema;
  const id = requiredAt(record.value, "id", path, providerIdAt);
  if (!id.ok) return id;
  const name = requiredAt(record.value, "name", path, (item, at) => stringAt(item, at, true));
  if (!name.ok) return name;
  const host = requiredAt(record.value, "host", path, sha256At);
  if (!host.ok) return host;
  const platform = requiredAt(record.value, "platform", path, (item, at) => stringAt(item, at, true));
  if (!platform.ok) return platform;
  const architecture = requiredAt(record.value, "architecture", path, guestArchitectureAt);
  if (!architecture.ok) return architecture;

  const releasePath = child(path, "release");
  const releaseRecord = requiredAt(record.value, "release", path, recordAt);
  if (!releaseRecord.ok) return releaseRecord;
  const unexpectedRelease = onlyFields(
    releaseRecord.value,
    ["name", "publisher", "version", "artifactManifest"],
    releasePath,
  );
  if (unexpectedRelease) return unexpectedRelease;
  const releaseName = requiredAt(releaseRecord.value, "name", releasePath, releaseNameAt);
  if (!releaseName.ok) return releaseName;
  const publisher = requiredAt(releaseRecord.value, "publisher", releasePath, publisherIdAt);
  if (!publisher.ok) return publisher;
  const version = requiredAt(releaseRecord.value, "version", releasePath, (item, at) => stringAt(item, at, true));
  if (!version.ok) return version;
  const artifactManifest = requiredAt(releaseRecord.value, "artifactManifest", releasePath, sha256At);
  if (!artifactManifest.ok) return artifactManifest;
  if (releaseName.value !== `fabric_${artifactManifest.value}`) {
    return fail(child(releasePath, "name"), "invalid-value", "Release name must be derived from the artifact manifest digest.");
  }

  const backendsPath = child(path, "backends");
  const backendArray = requiredAt(record.value, "backends", path, arrayAt);
  if (!backendArray.ok) return backendArray;
  const backends: Backend[] = [];
  const availableKinds = new Set<Backend["kind"]>();
  for (const [index, backend] of backendArray.value.entries()) {
    const parsed = parseBackendAt(backend, child(backendsPath, index));
    if (!parsed.ok) return parsed;
    if (availableKinds.has(parsed.value.kind)) {
      return fail(child(child(backendsPath, index), "kind"), "invalid-value", "Available backend kinds must be unique.");
    }
    availableKinds.add(parsed.value.kind);
    backends.push(parsed.value);
  }

  const unavailable = requiredAt(record.value, "unavailable", path, parseUnavailable);
  if (!unavailable.ok) return unavailable;
  for (const [index, backend] of unavailable.value.entries()) {
    if (availableKinds.has(backend.kind)) {
      return fail(
        child(child(child(path, "unavailable"), index), "kind"),
        "invalid-value",
        "A backend cannot be available and unavailable at the same time.",
      );
    }
  }

  const refusal = optionalStringField(record.value, "nativeAdmissionRefusal", path);
  if (!refusal.ok) return refusal;
  if (refusal.value && !availableKinds.has("native-vm")) {
    return fail(child(path, "nativeAdmissionRefusal"), "invalid-value", "Native admission requires a native backend.");
  }
  const directNetworking = record.value.directNetworking;
  if (Object.hasOwn(record.value, "directNetworking") && directNetworking !== true) {
    return fail(child(path, "directNetworking"), "invalid-value", "Expected true when direct guest networking is enabled.");
  }
  const networkRefusal = optionalStringField(record.value, "nativeNetworkRefusal", path);
  if (!networkRefusal.ok) return networkRefusal;
  if (networkRefusal.value && (!directNetworking || !availableKinds.has("native-vm"))) {
    return fail(child(path, "nativeNetworkRefusal"), "invalid-value", "A native network refusal requires an approved provider with a native backend.");
  }
  const limitsPath = child(path, "limits");
  const limitsRecord = requiredAt(record.value, "limits", path, recordAt);
  if (!limitsRecord.ok) return limitsRecord;
  const unexpectedLimits = onlyFields(
    limitsRecord.value,
    ["cores", "capacitySlots", "maxGuestMemoryMiB", "maxSeconds"],
    limitsPath,
  );
  if (unexpectedLimits) return unexpectedLimits;
  const limits: Record<string, number> = {};
  for (const key of ["cores", "capacitySlots", "maxGuestMemoryMiB", "maxSeconds"] as const) {
    const parsed = requiredAt(limitsRecord.value, key, limitsPath, (item, at) => numberAt(item, at, { integer: true, minimum: 1 }));
    if (!parsed.ok) return parsed;
    limits[key] = parsed.value;
  }

  const workspacesPath = child(path, "workspaces");
  const workspaceArray = requiredAt(record.value, "workspaces", path, arrayAt);
  if (!workspaceArray.ok) return workspaceArray;
  const workspaces = [];
  const workspaceNames = new Set<string>();
  for (const [index, workspace] of workspaceArray.value.entries()) {
    const parsed = workspaceNameAt(workspace, child(workspacesPath, index));
    if (!parsed.ok) return parsed;
    if (workspaceNames.has(parsed.value)) {
      return fail(child(workspacesPath, index), "invalid-value", "Workspace names must be unique per provider.");
    }
    workspaceNames.add(parsed.value);
    workspaces.push(parsed.value);
  }

  const publishedReleases = Object.hasOwn(record.value, "publishedReleases")
    ? requiredAt(record.value, "publishedReleases", path, publishedReleasesAt)
    : ok(undefined);
  if (!publishedReleases.ok) return publishedReleases;

  return ok({
    schema: schema.value,
    id: id.value,
    name: name.value,
    host: host.value,
    platform: platform.value,
    architecture: architecture.value,
    release: {
      name: releaseName.value,
      publisher: publisher.value,
      version: version.value,
      artifactManifest: artifactManifest.value,
    },
    backends,
    unavailable: unavailable.value,
    ...(directNetworking === true && { directNetworking }),
    ...(refusal.value && { nativeAdmissionRefusal: refusal.value }),
    ...(networkRefusal.value && { nativeNetworkRefusal: networkRefusal.value }),
    limits: {
      cores: limits.cores!,
      capacitySlots: limits.capacitySlots!,
      maxGuestMemoryMiB: limits.maxGuestMemoryMiB!,
      maxSeconds: limits.maxSeconds!,
    },
    workspaces,
    ...(publishedReleases.value && { publishedReleases: publishedReleases.value }),
  });
}

export function parseOffer(value: unknown): ParseResult<Offer> {
  const path = "$";
  const data = checkJsonData(value);
  if (!data.ok) return data;
  const record = recordAt(data.value, path);
  if (!record.ok) return record;
  const unexpected = onlyFields(record.value, ["provider", "freeCores", "freeSlots", "freeMemoryMiB", "freeGuestBudgetMiB", "hostCpuPercent", "hostAvailableMiB", "at", "roots"], path);
  if (unexpected) return unexpected;
  const provider = requiredAt(record.value, "provider", path, providerIdAt);
  if (!provider.ok) return provider;
  const values: Record<string, number> = {};
  for (const key of ["freeCores", "freeSlots", "freeMemoryMiB"] as const) {
    const parsed = requiredAt(record.value, key, path, (item, at) => numberAt(item, at, { integer: true, minimum: 0 }));
    if (!parsed.ok) return parsed;
    values[key] = parsed.value;
  }
  const at = requiredAt(record.value, "at", path, (item, where) => numberAt(item, where, { minimum: 0 }));
  if (!at.ok) return at;
  const budget = requiredAt(record.value, "freeGuestBudgetMiB", path, (item, at) => numberAt(item, at, { integer: true, minimum: values.freeMemoryMiB! }));
  if (!budget.ok) return budget;
  const cpu = Object.hasOwn(record.value, "hostCpuPercent")
    ? numberAt(record.value.hostCpuPercent, child(path, "hostCpuPercent"), { integer: true, minimum: 0, maximum: 100 })
    : ok(undefined);
  if (!cpu.ok) return cpu;
  const available = Object.hasOwn(record.value, "hostAvailableMiB")
    ? numberAt(record.value.hostAvailableMiB, child(path, "hostAvailableMiB"), { integer: true, minimum: 0 })
    : ok(undefined);
  if (!available.ok) return available;
  const roots = Object.hasOwn(record.value, "roots") ? guestRootOfferAt(record.value.roots, child(path, "roots")) : ok(undefined);
  if (!roots.ok) return roots;
  return ok({
    ...(roots.value && { roots: roots.value }),
    provider: provider.value,
    freeCores: values.freeCores!,
    freeSlots: values.freeSlots!,
    freeMemoryMiB: values.freeMemoryMiB!,
    freeGuestBudgetMiB: budget.value,
    ...(cpu.value !== undefined && { hostCpuPercent: cpu.value }),
    ...(available.value !== undefined && { hostAvailableMiB: available.value }),
    at: at.value,
  });
}

export function parseMountGrant(value: unknown): ParseResult<MountGrant> {
  const path = "$";
  const data = checkJsonData(value);
  if (!data.ok) return data;
  const record = recordAt(data.value, path);
  if (!record.ok) return record;
  const unexpected = onlyFields(record.value, ["export", "mode", "job", "exporter", "url", "token", "expiresAt", "snapshot"], path);
  if (unexpected) return unexpected;

  const exportName = requiredAt(record.value, "export", path, exportNameAt);
  if (!exportName.ok) return exportName;
  const mode = requiredAt(record.value, "mode", path, (item, at) => literalAt(item, ["ro", "rw"] as const, at));
  if (!mode.ok) return mode;
  const snapshot = Object.hasOwn(record.value, "snapshot") ? exportSnapshotAt(record.value.snapshot, child(path, "snapshot")) : ok(undefined);
  if (!snapshot.ok) return snapshot;
  if (snapshot.value && mode.value !== "ro") return fail(child(path, "mode"), "invalid-value", "Snapshot mounts are read-only.");
  const job = requiredAt(record.value, "job", path, jobIdAt);
  if (!job.ok) return job;
  const exporter = requiredAt(record.value, "exporter", path, providerIdAt);
  if (!exporter.ok) return exporter;
  const url = requiredAt(record.value, "url", path, (item, at) => textWithoutNulAt(item, at, true));
  if (!url.ok) return url;
  const token = requiredAt(record.value, "token", path, (item, at) => textWithoutNulAt(item, at, true));
  if (!token.ok) return token;
  const expiresAt = requiredAt(record.value, "expiresAt", path, (item, at) => numberAt(item, at, { minimum: 0 }));
  if (!expiresAt.ok) return expiresAt;
  return ok({
    export: exportName.value,
    mode: mode.value,
    job: job.value,
    exporter: exporter.value,
    url: url.value,
    token: token.value,
    ...(snapshot.value && { snapshot: snapshot.value }),
    expiresAt: expiresAt.value,
  });
}

function nullPrototype<T extends object>(value: T): T {
  return Object.assign(Object.create(null), value) as T;
}

function nullableAt(record: Record<string, unknown>, path: string): ParseResult<boolean | undefined> {
  if (!Object.hasOwn(record, "nullable")) return ok(undefined);
  return booleanAt(record.nullable, child(path, "nullable"));
}

function parseSchemaAt(value: unknown, path: string): ParseResult<JsonSchema> {
  const data = checkJsonData(value, path);
  if (!data.ok) return data;
  const record = recordAt(data.value, path);
  if (!record.ok) return record;

  if (!Object.hasOwn(record.value, "type") && Object.hasOwn(record.value, "enum")) {
    const unexpected = onlyFields(record.value, ["enum", "nullable"], path);
    if (unexpected) return unexpected;
    const values = requiredAt(record.value, "enum", path, arrayAt);
    if (!values.ok) return values;
    if (values.value.length === 0) return fail(child(path, "enum"), "invalid-value", "An enum needs at least one string.");
    if (values.value.length > 256) return fail(child(path, "enum"), "invalid-value", "An enum allows at most 256 strings.");
    const entries: string[] = [];
    const seen = new Set<string>();
    for (let index = 0; index < values.value.length; index++) {
      const item = stringAt(values.value[index], child(child(path, "enum"), index));
      if (!item.ok) return item;
      if (seen.has(item.value)) return fail(child(child(path, "enum"), index), "invalid-value", "Enum strings must be unique.");
      seen.add(item.value);
      entries.push(item.value);
    }
    const nullable = nullableAt(record.value, path);
    if (!nullable.ok) return nullable;
    return ok<JsonSchema>(nullPrototype({ enum: entries, ...(nullable.value === undefined ? {} : { nullable: nullable.value }) }));
  }

  const type = requiredAt(record.value, "type", path, (item, at) => literalAt(item, ["object", "string", "number", "integer", "boolean", "array"] as const, at));
  if (!type.ok) return type;

  if (type.value === "object") {
    const unexpected = onlyFields(record.value, ["type", "properties", "required", "nullable"], path);
    if (unexpected) return unexpected;
    let properties: Record<string, JsonSchema> | undefined;
    if (Object.hasOwn(record.value, "properties")) {
      const propertiesPath = child(path, "properties");
      const propertiesRecord = recordAt(record.value.properties, propertiesPath);
      if (!propertiesRecord.ok) return propertiesRecord;
      const entries: [string, JsonSchema][] = [];
      for (const key of Object.keys(propertiesRecord.value)) {
        const keyPath = child(propertiesPath, key);
        const name = textWithoutNulAt(key, keyPath, true);
        if (!name.ok) return name;
        if (name.value.length > 128) return fail(keyPath, "invalid-value", "Property names must contain at most 128 characters.");
        const property = parseSchemaAt(propertiesRecord.value[key], keyPath);
        if (!property.ok) return property;
        entries.push([key, property.value]);
      }
      properties = dictionary(entries);
    }

    let required: string[] | undefined;
    if (Object.hasOwn(record.value, "required")) {
      const requiredPath = child(path, "required");
      const requiredArray = arrayAt(record.value.required, requiredPath);
      if (!requiredArray.ok) return requiredArray;
      required = [];
      const seen = new Set<string>();
      for (let index = 0; index < requiredArray.value.length; index++) {
        const name = stringAt(requiredArray.value[index], child(requiredPath, index), true);
        if (!name.ok) return name;
        if (properties?.[name.value] === undefined) {
          return fail(child(requiredPath, index), "invalid-value", "Required properties must be declared.");
        }
        if (seen.has(name.value)) return fail(child(requiredPath, index), "invalid-value", "Required properties must be unique.");
        seen.add(name.value);
        required.push(name.value);
      }
    }
    const nullable = nullableAt(record.value, path);
    if (!nullable.ok) return nullable;
    return ok<JsonSchema>(nullPrototype({
      type: "object",
      ...(properties === undefined ? {} : { properties }),
      ...(required === undefined ? {} : { required }),
      ...(nullable.value === undefined ? {} : { nullable: nullable.value }),
    }));
  }

  if (type.value === "array") {
    const unexpected = onlyFields(record.value, ["type", "items", "nullable"], path);
    if (unexpected) return unexpected;
    const items = requiredAt(record.value, "items", path, parseSchemaAt);
    if (!items.ok) return items;
    const nullable = nullableAt(record.value, path);
    if (!nullable.ok) return nullable;
    return ok<JsonSchema>(nullPrototype({ type: "array", items: items.value, ...(nullable.value === undefined ? {} : { nullable: nullable.value }) }));
  }

  const unexpected = onlyFields(record.value, ["type", "nullable"], path);
  if (unexpected) return unexpected;
  const nullable = nullableAt(record.value, path);
  if (!nullable.ok) return nullable;
  return ok<JsonSchema>(nullPrototype({ type: type.value, ...(nullable.value === undefined ? {} : { nullable: nullable.value }) }));
}

export function parseCapabilityDescriptor(value: unknown): ParseResult<CapabilityDescriptor> {
  return capabilityDescriptorAt(value, "$");
}

function capabilityDescriptorAt(value: unknown, path: string): ParseResult<CapabilityDescriptor> {
  const strictData = checkJsonData(value, path);
  const data = strictData.ok ? strictData : checkJsonData(value, path, true);
  if (!data.ok) return data;
  const record = recordAt(data.value, path);
  if (!record.ok) return record;
  const unexpected = onlyFields(record.value, ["id", "contract", "verbs"], path);
  if (unexpected) return unexpected;
  const id = requiredAt(record.value, "id", path, capabilityIdAt);
  if (!id.ok) return id;
  const contract = requiredAt(record.value, "contract", path, (item, at) => numberAt(item, at, { integer: true, minimum: 1 }));
  if (!contract.ok) return contract;
  const verbsPath = child(path, "verbs");
  const verbsData = requiredAt(record.value, "verbs", path, (item, at) => checkJsonData(item, at, true));
  if (!verbsData.ok) return verbsData;
  const verbArray = arrayAt(verbsData.value, verbsPath);
  if (!verbArray.ok) return verbArray;
  if (verbArray.value.length === 0) return fail(verbsPath, "invalid-value", "At least one verb is required.");

  const verbs: CapabilityVerb[] = [];
  const names = new Set<string>();
  for (let index = 0; index < verbArray.value.length; index++) {
    const verbPath = child(verbsPath, index);
    const verbData = checkJsonData(verbArray.value[index], verbPath, true);
    if (!verbData.ok) return verbData;
    const verbRecord = recordAt(verbData.value, verbPath);
    if (!verbRecord.ok) return verbRecord;
    const unexpectedVerb = onlyFields(verbRecord.value, ["name", "description", "input", "output", "stream"], verbPath);
    if (unexpectedVerb) return unexpectedVerb;
    const name = requiredAt(verbRecord.value, "name", verbPath, (item, at) => stringAt(item, at, true));
    if (!name.ok) return name;
    if (!/^[A-Za-z][A-Za-z0-9._-]{0,63}$/.test(name.value)) {
      return fail(child(verbPath, "name"), "invalid-value", "Expected a safe verb name of at most 64 characters.");
    }
    if (names.has(name.value)) return fail(child(verbPath, "name"), "invalid-value", "Verb names must be unique.");
    names.add(name.value);
    const description = requiredAt(verbRecord.value, "description", verbPath, (item, at) => stringAt(item, at, true));
    if (!description.ok) return description;
    const input = requiredAt(verbRecord.value, "input", verbPath, parseSchemaAt);
    if (!input.ok) return input;
    const output = requiredAt(verbRecord.value, "output", verbPath, parseSchemaAt);
    if (!output.ok) return output;
    const stream = verbRecord.value.stream;
    if (Object.hasOwn(verbRecord.value, "stream") && stream !== true) {
      return fail(child(verbPath, "stream"), "invalid-value", "Expected true for a streaming verb.");
    }
    verbs.push({
      name: name.value, description: description.value, input: input.value, output: output.value,
      ...(stream === true && { stream }),
    });
  }
  const first = verbs[0];
  if (first === undefined) return fail(verbsPath, "invalid-value", "At least one verb is required.");
  if (!strictData.ok) return strictData;
  return ok({ id: id.value, contract: contract.value, verbs: [first, ...verbs.slice(1)] });
}

function validateValueAt(schema: JsonSchema, value: unknown, path: string): ParseResult<JsonValue> {
  if (value === null && schema.nullable === true) return ok(null);
  if (schema.type === undefined) {
    if (typeof value !== "string") return fail(path, "invalid-type", "Expected an enum string.");
    if (!schema.enum.includes(value)) return fail(path, "invalid-value", "Expected one of the enum strings.");
    return stringAt(value, path);
  }
  if (schema.type === "object") {
    const record = recordAt(value, path);
    if (!record.ok) return record;
    const properties = schema.properties ?? {};
    for (const name of schema.required ?? []) {
      if (!Object.hasOwn(record.value, name)) return fail(child(path, name), "missing-field", "Field is required.");
    }
    const unexpected = onlyFields(record.value, Object.keys(properties), path);
    if (unexpected) return unexpected;
    for (const key of Object.keys(properties)) {
      if (!Object.hasOwn(record.value, key)) continue;
      const property = properties[key];
      if (property === undefined) continue;
      const parsed = validateValueAt(property, record.value[key], child(path, key));
      if (!parsed.ok) return parsed;
    }
    return ok(value as JsonValue);
  }
  if (schema.type === "array") {
    const array = arrayAt(value, path);
    if (!array.ok) return array;
    for (let index = 0; index < array.value.length; index++) {
      const item = validateValueAt(schema.items, array.value[index], child(path, index));
      if (!item.ok) return item;
    }
    return ok(value as JsonValue);
  }
  if (schema.type === "string") return stringAt(value, path);
  if (schema.type === "boolean") return booleanAt(value, path);
  return numberAt(value, path, { integer: schema.type === "integer" });
}

export function validateAgainstSchema(schema: JsonSchema, value: unknown): ParseResult<JsonValue> {
  const schemaData = checkJsonData(schema);
  if (!schemaData.ok) return schemaData;
  const parsedSchema = parseSchemaAt(schemaData.value, "$");
  if (!parsedSchema.ok) return parsedSchema;
  const data = checkJsonData(value);
  if (!data.ok) return data;
  return validateValueAt(parsedSchema.value, data.value, "$");
}

export function artifactPathAt(value: unknown, path: string): ParseResult<string> {
  const text = filesystemPathAt(value, path);
  if (!text.ok) return text;
  if (
    text.value.length === 0 ||
    text.value.startsWith("/") ||
    text.value.includes("\\") ||
    text.value.includes("\0") ||
    text.value.split("/").some((part) => part.length === 0 || part === "." || part === "..")
  ) {
    return fail(path, "invalid-value", "Expected a normalized relative path of at most 4096 characters.");
  }
  return text;
}

interface ManifestPathNode {
  readonly children: Map<string, ManifestPathNode>;
  file: boolean;
}

function addManifestPath(root: ManifestPathNode, path: string): "conflict" | "duplicate" | undefined {
  let node = root;
  for (const segment of path.split("/")) {
    if (node.file) return "conflict";
    let next = node.children.get(segment);
    if (next === undefined) {
      next = { children: new Map(), file: false };
      node.children.set(segment, next);
    }
    node = next;
  }
  if (node.children.size > 0) return "conflict";
  if (node.file) return "duplicate";
  node.file = true;
  return undefined;
}

export function parseArtifactManifest(value: unknown): ParseResult<ArtifactManifest> {
  const path = "$";
  const data = checkJsonData(value);
  if (!data.ok) return data;
  const record = recordAt(data.value, path);
  if (!record.ok) return record;
  const unexpected = onlyFields(record.value, ["schema", "publisher", "files", "capabilities", "kernels"], path);
  if (unexpected) return unexpected;

  const schema = requiredAt(record.value, "schema", path, (item, at) => literalAt(item, [1] as const, at));
  if (!schema.ok) return schema;
  const publisher = requiredAt(record.value, "publisher", path, publisherIdAt);
  if (!publisher.ok) return publisher;

  const filesPath = child(path, "files");
  const fileArray = requiredAt(record.value, "files", path, arrayAt);
  if (!fileArray.ok) return fileArray;
  const files: ArtifactManifest["files"][number][] = [];
  const pathTrie: ManifestPathNode = { children: new Map(), file: false };
  for (let index = 0; index < fileArray.value.length; index++) {
    const filePath = child(filesPath, index);
    const file = recordAt(fileArray.value[index], filePath);
    if (!file.ok) return file;
    const unexpectedFile = onlyFields(file.value, ["path", "sha256", "bytes"], filePath);
    if (unexpectedFile) return unexpectedFile;
    const relativePath = requiredAt(file.value, "path", filePath, artifactPathAt);
    if (!relativePath.ok) return relativePath;
    const conflict = addManifestPath(pathTrie, relativePath.value);
    if (conflict === "duplicate") return fail(child(filePath, "path"), "invalid-value", "Manifest paths must be unique.");
    if (conflict === "conflict") return fail(child(filePath, "path"), "invalid-value", "A manifest file cannot be a parent directory.");
    const sha256 = requiredAt(file.value, "sha256", filePath, sha256At);
    if (!sha256.ok) return sha256;
    const bytes = requiredAt(file.value, "bytes", filePath, (item, at) => numberAt(item, at, { integer: true, minimum: 0 }));
    if (!bytes.ok) return bytes;
    files.push({ path: relativePath.value, sha256: sha256.value, bytes: bytes.value });
  }

  const capabilities = requiredAt(record.value, "capabilities", path, parseArtifactCapabilities);
  if (!capabilities.ok) return capabilities;

  const kernelsPath = child(path, "kernels");
  const kernelArray = requiredAt(record.value, "kernels", path, arrayAt);
  if (!kernelArray.ok) return kernelArray;
  // JavaScript application releases can expose services without a guest image.
  // Each declared kernel digest is still validated and must be unique.
  const kernels = [];
  const digests = new Set<string>();
  for (let index = 0; index < kernelArray.value.length; index++) {
    const kernel = sha256At(kernelArray.value[index], child(kernelsPath, index));
    if (!kernel.ok) return kernel;
    if (digests.has(kernel.value)) return fail(child(kernelsPath, index), "invalid-value", "Kernel digests must be unique.");
    digests.add(kernel.value);
    kernels.push(kernel.value);
  }

  return ok({
    schema: schema.value,
    publisher: publisher.value,
    files,
    capabilities: capabilities.value,
    kernels,
  });
}

export const parseProviderCapabilitiesJson = jsonParser(parseProviderCapabilities);
export const parseOfferJson = jsonParser(parseOffer);
export const parseCapabilityDescriptorJson = jsonParser(parseCapabilityDescriptor);
export const parseArtifactManifestJson = jsonParser(parseArtifactManifest);
export const parseMountGrantJson = jsonParser(parseMountGrant);
