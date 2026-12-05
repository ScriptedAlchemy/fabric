import {
  providerIdAt,
  publisherIdAt,
  releaseNameAt,
  sha256At,
  workspaceNameAt,
} from "./identifiers.ts";
import { parseBackendAt } from "./jobs.ts";
import {
  arrayAt,
  child,
  fail,
  fieldAt,
  literalAt,
  numberAt,
  ok,
  onlyFields,
  optionalStringField,
  recordAt,
  stringAt,
} from "./validation.ts";
import type {
  Backend,
  CapabilityDescriptor,
  CapabilityVerb,
  JsonValue,
  Offer,
  ParseResult,
  ProviderCapabilities,
} from "./types.ts";

export function parseContractVersionsAt(value: unknown, path: string): ParseResult<readonly number[]> {
  const array = arrayAt(value, path);
  if (!array.ok) return array;
  if (array.value.length === 0) return fail(path, "invalid-value", "At least one contract version is required.");
  const versions: number[] = [];
  const seen = new Set<number>();
  for (const [index, item] of array.value.entries()) {
    const itemPath = child(path, index);
    const version = numberAt(item, itemPath, { integer: true, minimum: 1 });
    if (!version.ok) return version;
    if (seen.has(version.value)) return fail(itemPath, "invalid-value", "Contract versions must be unique.");
    seen.add(version.value);
    versions.push(version.value);
  }
  return ok(versions);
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
    const kindField = fieldAt(record.value, "kind", itemPath);
    if (!kindField.ok) return kindField;
    const kind = literalAt(kindField.value, ["native-vm", "wasm", "process"] as const, child(itemPath, "kind"));
    if (!kind.ok) return kind;
    if (seen.has(kind.value)) return fail(child(itemPath, "kind"), "invalid-value", "Unavailable backend kinds must be unique.");
    seen.add(kind.value);
    const whyField = fieldAt(record.value, "why", itemPath);
    if (!whyField.ok) return whyField;
    const why = stringAt(whyField.value, child(itemPath, "why"), true);
    if (!why.ok) return why;
    const fix = optionalStringField(record.value, "fix", itemPath);
    if (!fix.ok) return fix;
    result.push({ kind: kind.value, why: why.value, ...(fix.value === undefined ? {} : { fix: fix.value }) });
  }
  return ok(result);
}

export function parseProviderCapabilities(value: unknown): ParseResult<ProviderCapabilities> {
  const path = "$";
  const record = recordAt(value, path);
  if (!record.ok) return record;
  const unexpected = onlyFields(
    record.value,
    ["schema", "id", "name", "platform", "release", "contracts", "backends", "unavailable", "limits", "workspaces"],
    path,
  );
  if (unexpected) return unexpected;

  const schemaField = fieldAt(record.value, "schema", path);
  if (!schemaField.ok) return schemaField;
  const schema = literalAt(schemaField.value, [1] as const, child(path, "schema"));
  if (!schema.ok) return schema;
  const idField = fieldAt(record.value, "id", path);
  if (!idField.ok) return idField;
  const id = providerIdAt(idField.value, child(path, "id"));
  if (!id.ok) return id;
  const nameField = fieldAt(record.value, "name", path);
  if (!nameField.ok) return nameField;
  const name = stringAt(nameField.value, child(path, "name"), true);
  if (!name.ok) return name;
  const platformField = fieldAt(record.value, "platform", path);
  if (!platformField.ok) return platformField;
  const platform = stringAt(platformField.value, child(path, "platform"), true);
  if (!platform.ok) return platform;

  const releaseField = fieldAt(record.value, "release", path);
  if (!releaseField.ok) return releaseField;
  const releasePath = child(path, "release");
  const releaseRecord = recordAt(releaseField.value, releasePath);
  if (!releaseRecord.ok) return releaseRecord;
  const unexpectedRelease = onlyFields(
    releaseRecord.value,
    ["name", "publisher", "version", "artifactManifest"],
    releasePath,
  );
  if (unexpectedRelease) return unexpectedRelease;
  const releaseNameField = fieldAt(releaseRecord.value, "name", releasePath);
  if (!releaseNameField.ok) return releaseNameField;
  const releaseName = releaseNameAt(releaseNameField.value, child(releasePath, "name"));
  if (!releaseName.ok) return releaseName;
  const publisherField = fieldAt(releaseRecord.value, "publisher", releasePath);
  if (!publisherField.ok) return publisherField;
  const publisher = publisherIdAt(publisherField.value, child(releasePath, "publisher"));
  if (!publisher.ok) return publisher;
  const versionField = fieldAt(releaseRecord.value, "version", releasePath);
  if (!versionField.ok) return versionField;
  const version = stringAt(versionField.value, child(releasePath, "version"), true);
  if (!version.ok) return version;
  const manifestField = fieldAt(releaseRecord.value, "artifactManifest", releasePath);
  if (!manifestField.ok) return manifestField;
  const artifactManifest = sha256At(manifestField.value, child(releasePath, "artifactManifest"));
  if (!artifactManifest.ok) return artifactManifest;
  if (releaseName.value !== `fabric_${artifactManifest.value}`) {
    return fail(child(releasePath, "name"), "invalid-value", "Release name must be derived from the artifact manifest digest.");
  }

  const contractsField = fieldAt(record.value, "contracts", path);
  if (!contractsField.ok) return contractsField;
  const contractsPath = child(path, "contracts");
  const contractsRecord = recordAt(contractsField.value, contractsPath);
  if (!contractsRecord.ok) return contractsRecord;
  const contracts: [string, readonly number[]][] = [];
  for (const [capability, versions] of Object.entries(contractsRecord.value)) {
    if (capability.length === 0) return fail(contractsPath, "invalid-value", "Capability ids must not be empty.");
    const parsed = parseContractVersionsAt(versions, child(contractsPath, capability));
    if (!parsed.ok) return parsed;
    contracts.push([capability, parsed.value]);
  }

  const backendsField = fieldAt(record.value, "backends", path);
  if (!backendsField.ok) return backendsField;
  const backendsPath = child(path, "backends");
  const backendArray = arrayAt(backendsField.value, backendsPath);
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

  const unavailableField = fieldAt(record.value, "unavailable", path);
  if (!unavailableField.ok) return unavailableField;
  const unavailable = parseUnavailable(unavailableField.value, child(path, "unavailable"));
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

  const limitsField = fieldAt(record.value, "limits", path);
  if (!limitsField.ok) return limitsField;
  const limitsPath = child(path, "limits");
  const limitsRecord = recordAt(limitsField.value, limitsPath);
  if (!limitsRecord.ok) return limitsRecord;
  const unexpectedLimits = onlyFields(
    limitsRecord.value,
    ["cores", "capacitySlots", "maxGuestMemoryMiB", "maxSeconds"],
    limitsPath,
  );
  if (unexpectedLimits) return unexpectedLimits;
  const limits: Record<string, number> = {};
  for (const key of ["cores", "capacitySlots", "maxGuestMemoryMiB", "maxSeconds"] as const) {
    const field = fieldAt(limitsRecord.value, key, limitsPath);
    if (!field.ok) return field;
    const parsed = numberAt(field.value, child(limitsPath, key), { integer: true, minimum: 1 });
    if (!parsed.ok) return parsed;
    limits[key] = parsed.value;
  }

  const workspacesField = fieldAt(record.value, "workspaces", path);
  if (!workspacesField.ok) return workspacesField;
  const workspacesPath = child(path, "workspaces");
  const workspaceArray = arrayAt(workspacesField.value, workspacesPath);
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

  return ok({
    schema: schema.value,
    id: id.value,
    name: name.value,
    platform: platform.value,
    release: {
      name: releaseName.value,
      publisher: publisher.value,
      version: version.value,
      artifactManifest: artifactManifest.value,
    },
    contracts: Object.fromEntries(contracts),
    backends,
    unavailable: unavailable.value,
    limits: {
      cores: limits.cores!,
      capacitySlots: limits.capacitySlots!,
      maxGuestMemoryMiB: limits.maxGuestMemoryMiB!,
      maxSeconds: limits.maxSeconds!,
    },
    workspaces,
  });
}

export function parseOffer(value: unknown): ParseResult<Offer> {
  const path = "$";
  const record = recordAt(value, path);
  if (!record.ok) return record;
  const unexpected = onlyFields(record.value, ["provider", "freeCores", "freeSlots", "freeMemoryMiB", "at"], path);
  if (unexpected) return unexpected;
  const providerField = fieldAt(record.value, "provider", path);
  if (!providerField.ok) return providerField;
  const provider = providerIdAt(providerField.value, child(path, "provider"));
  if (!provider.ok) return provider;
  const values: Record<string, number> = {};
  for (const key of ["freeCores", "freeSlots", "freeMemoryMiB"] as const) {
    const field = fieldAt(record.value, key, path);
    if (!field.ok) return field;
    const parsed = numberAt(field.value, child(path, key), { integer: true, minimum: 0 });
    if (!parsed.ok) return parsed;
    values[key] = parsed.value;
  }
  const atField = fieldAt(record.value, "at", path);
  if (!atField.ok) return atField;
  const at = numberAt(atField.value, child(path, "at"), { minimum: 0 });
  if (!at.ok) return at;
  return ok({
    provider: provider.value,
    freeCores: values.freeCores!,
    freeSlots: values.freeSlots!,
    freeMemoryMiB: values.freeMemoryMiB!,
    at: at.value,
  });
}

function parseJsonValue(value: unknown, path: string, ancestors: Set<object>): ParseResult<JsonValue> {
  if (value === null || typeof value === "string" || typeof value === "boolean") return ok(value);
  if (typeof value === "number") {
    return Number.isFinite(value)
      ? ok(value)
      : fail(path, "invalid-value", "JSON numbers must be finite.");
  }
  if (typeof value !== "object") return fail(path, "invalid-type", "Expected JSON schema data.");
  if (ancestors.has(value)) return fail(path, "invalid-value", "JSON schema data must not contain cycles.");
  if (value instanceof Uint8Array) return fail(path, "invalid-type", "Expected JSON schema data.");
  const prototype: unknown = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) {
    return fail(path, "invalid-type", "Expected plain JSON schema data.");
  }

  ancestors.add(value);
  if (Array.isArray(value)) {
    const result: JsonValue[] = [];
    for (const [index, item] of value.entries()) {
      const parsed = parseJsonValue(item, child(path, index), ancestors);
      if (!parsed.ok) {
        ancestors.delete(value);
        return parsed;
      }
      result.push(parsed.value);
    }
    ancestors.delete(value);
    return ok(result);
  }

  const result: [string, JsonValue][] = [];
  for (const [key, item] of Object.entries(value)) {
    const parsed = parseJsonValue(item, child(path, key), ancestors);
    if (!parsed.ok) {
      ancestors.delete(value);
      return parsed;
    }
    result.push([key, parsed.value]);
  }
  ancestors.delete(value);
  return ok(Object.fromEntries(result));
}

function isSchemaObject(value: JsonValue): value is { readonly [key: string]: JsonValue } {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parseCapabilityDescriptor(value: unknown): ParseResult<CapabilityDescriptor> {
  const path = "$";
  const record = recordAt(value, path);
  if (!record.ok) return record;
  const unexpected = onlyFields(record.value, ["id", "contracts", "verbs"], path);
  if (unexpected) return unexpected;
  const idField = fieldAt(record.value, "id", path);
  if (!idField.ok) return idField;
  const id = stringAt(idField.value, child(path, "id"), true);
  if (!id.ok) return id;
  const contractsField = fieldAt(record.value, "contracts", path);
  if (!contractsField.ok) return contractsField;
  const contracts = parseContractVersionsAt(contractsField.value, child(path, "contracts"));
  if (!contracts.ok) return contracts;
  const verbsField = fieldAt(record.value, "verbs", path);
  if (!verbsField.ok) return verbsField;
  const verbsPath = child(path, "verbs");
  const verbArray = arrayAt(verbsField.value, verbsPath);
  if (!verbArray.ok) return verbArray;

  const verbs: CapabilityVerb[] = [];
  const names = new Set<string>();
  for (const [index, item] of verbArray.value.entries()) {
    const verbPath = child(verbsPath, index);
    const verbRecord = recordAt(item, verbPath);
    if (!verbRecord.ok) return verbRecord;
    const unexpectedVerb = onlyFields(verbRecord.value, ["name", "description", "input", "output"], verbPath);
    if (unexpectedVerb) return unexpectedVerb;
    const nameField = fieldAt(verbRecord.value, "name", verbPath);
    if (!nameField.ok) return nameField;
    const name = stringAt(nameField.value, child(verbPath, "name"), true);
    if (!name.ok) return name;
    if (!/^[A-Za-z][A-Za-z0-9._-]{0,63}$/.test(name.value)) {
      return fail(child(verbPath, "name"), "invalid-value", "Expected a safe verb name of at most 64 characters.");
    }
    if (names.has(name.value)) return fail(child(verbPath, "name"), "invalid-value", "Verb names must be unique.");
    names.add(name.value);
    const descriptionField = fieldAt(verbRecord.value, "description", verbPath);
    if (!descriptionField.ok) return descriptionField;
    const description = stringAt(descriptionField.value, child(verbPath, "description"), true);
    if (!description.ok) return description;
    const inputField = fieldAt(verbRecord.value, "input", verbPath);
    if (!inputField.ok) return inputField;
    const input = parseJsonValue(inputField.value, child(verbPath, "input"), new Set());
    if (!input.ok) return input;
    const outputField = fieldAt(verbRecord.value, "output", verbPath);
    if (!outputField.ok) return outputField;
    const output = parseJsonValue(outputField.value, child(verbPath, "output"), new Set());
    if (!output.ok) return output;
    if (!isSchemaObject(input.value)) {
      return fail(child(verbPath, "input"), "invalid-type", "Expected a JSON-schema-like object.");
    }
    if (!isSchemaObject(output.value)) {
      return fail(child(verbPath, "output"), "invalid-type", "Expected a JSON-schema-like object.");
    }
    verbs.push({ name: name.value, description: description.value, input: input.value, output: output.value });
  }
  return ok({ id: id.value, contracts: contracts.value, verbs });
}
