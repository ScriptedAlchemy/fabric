import {
  exportNameAt,
  filesystemPathAt,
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
  fieldAt,
  jsonParser,
  literalAt,
  numberAt,
  ok,
  onlyFields,
  optionalStringField,
  recordAt,
  stringAt,
  textWithoutNulAt,
} from "./validation.ts";
import type {
  ArtifactCapability,
  ArtifactManifest,
  Backend,
  CapabilityDescriptor,
  CapabilityVerb,
  JsonSchema,
  JsonValue,
  MountGrant,
  Offer,
  ParseResult,
  ProviderCapabilities,
} from "./types.ts";

function capabilityIdAt(value: unknown, path: string): ParseResult<string> {
  const id = textWithoutNulAt(value, path, true);
  if (!id.ok) return id;
  if (!/^[A-Za-z][A-Za-z0-9._-]{0,127}$/.test(id.value)) {
    return fail(path, "invalid-value", "Expected a safe capability id of at most 128 characters.");
  }
  return id;
}

export function parseContractVersionsAt(value: unknown, path: string): ParseResult<readonly number[]> {
  const array = arrayAt(value, path);
  if (!array.ok) return array;
  if (array.value.length === 0) return fail(path, "invalid-value", "At least one contract version is required.");
  if (array.value.length > 64) return fail(path, "invalid-value", "At most 64 contract versions are allowed.");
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
  const data = checkJsonData(value);
  if (!data.ok) return data;
  const record = recordAt(data.value, path);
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
  for (const capability of Object.keys(contractsRecord.value)) {
    const capabilityPath = child(contractsPath, capability);
    const id = textWithoutNulAt(capability, capabilityPath, true);
    if (!id.ok) return id;
    if (id.value.length > 128) {
      return fail(capabilityPath, "invalid-value", "Capability ids must contain at most 128 characters.");
    }
    const parsed = parseContractVersionsAt(contractsRecord.value[capability], capabilityPath);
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
    contracts: dictionary(contracts),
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
  const data = checkJsonData(value);
  if (!data.ok) return data;
  const record = recordAt(data.value, path);
  if (!record.ok) return record;
  const unexpected = onlyFields(record.value, ["provider", "freeCores", "freeSlots", "freeMemoryMiB", "freeGuestBudgetMiB", "at", "roots"], path);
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
  const budgetField = fieldAt(record.value, "freeGuestBudgetMiB", path);
  if (!budgetField.ok) return budgetField;
  const budget = numberAt(budgetField.value, child(path, "freeGuestBudgetMiB"), { integer: true, minimum: values.freeMemoryMiB! });
  if (!budget.ok) return budget;
  const roots = Object.hasOwn(record.value, "roots") ? guestRootOfferAt(record.value.roots, child(path, "roots")) : ok(undefined);
  if (!roots.ok) return roots;
  return ok({
    ...(roots.value && { roots: roots.value }),
    provider: provider.value,
    freeCores: values.freeCores!,
    freeSlots: values.freeSlots!,
    freeMemoryMiB: values.freeMemoryMiB!,
    freeGuestBudgetMiB: budget.value,
    at: at.value,
  });
}

export function parseMountGrant(value: unknown): ParseResult<MountGrant> {
  const path = "$";
  const data = checkJsonData(value);
  if (!data.ok) return data;
  const record = recordAt(data.value, path);
  if (!record.ok) return record;
  const unexpected = onlyFields(record.value, ["export", "mode", "job", "exporter", "url", "token", "expiresAt"], path);
  if (unexpected) return unexpected;

  const exportField = fieldAt(record.value, "export", path);
  if (!exportField.ok) return exportField;
  const exportName = exportNameAt(exportField.value, child(path, "export"));
  if (!exportName.ok) return exportName;
  const modeField = fieldAt(record.value, "mode", path);
  if (!modeField.ok) return modeField;
  const mode = literalAt(modeField.value, ["ro", "rw"] as const, child(path, "mode"));
  if (!mode.ok) return mode;
  const jobField = fieldAt(record.value, "job", path);
  if (!jobField.ok) return jobField;
  const job = jobIdAt(jobField.value, child(path, "job"));
  if (!job.ok) return job;
  const exporterField = fieldAt(record.value, "exporter", path);
  if (!exporterField.ok) return exporterField;
  const exporter = providerIdAt(exporterField.value, child(path, "exporter"));
  if (!exporter.ok) return exporter;
  const urlField = fieldAt(record.value, "url", path);
  if (!urlField.ok) return urlField;
  const url = textWithoutNulAt(urlField.value, child(path, "url"), true);
  if (!url.ok) return url;
  const tokenField = fieldAt(record.value, "token", path);
  if (!tokenField.ok) return tokenField;
  const token = textWithoutNulAt(tokenField.value, child(path, "token"), true);
  if (!token.ok) return token;
  const expiresField = fieldAt(record.value, "expiresAt", path);
  if (!expiresField.ok) return expiresField;
  const expiresAt = numberAt(expiresField.value, child(path, "expiresAt"), { minimum: 0 });
  if (!expiresAt.ok) return expiresAt;
  return ok({
    export: exportName.value,
    mode: mode.value,
    job: job.value,
    exporter: exporter.value,
    url: url.value,
    token: token.value,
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
    const enumField = fieldAt(record.value, "enum", path);
    if (!enumField.ok) return enumField;
    const values = arrayAt(enumField.value, child(path, "enum"));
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

  const typeField = fieldAt(record.value, "type", path);
  if (!typeField.ok) return typeField;
  const type = literalAt(typeField.value, ["object", "string", "number", "integer", "boolean", "array"] as const, child(path, "type"));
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
    const itemsField = fieldAt(record.value, "items", path);
    if (!itemsField.ok) return itemsField;
    const items = parseSchemaAt(itemsField.value, child(path, "items"));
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
  const path = "$";
  const strictData = checkJsonData(value, path);
  const data = strictData.ok ? strictData : checkJsonData(value, path, true);
  if (!data.ok) return data;
  const record = recordAt(data.value, path);
  if (!record.ok) return record;
  const unexpected = onlyFields(record.value, ["id", "contracts", "verbs"], path);
  if (unexpected) return unexpected;
  const idField = fieldAt(record.value, "id", path);
  if (!idField.ok) return idField;
  const id = capabilityIdAt(idField.value, child(path, "id"));
  if (!id.ok) return id;
  const contractsField = fieldAt(record.value, "contracts", path);
  if (!contractsField.ok) return contractsField;
  const contractsData = checkJsonData(contractsField.value, child(path, "contracts"));
  if (!contractsData.ok) return contractsData;
  const contracts = parseContractVersionsAt(contractsData.value, child(path, "contracts"));
  if (!contracts.ok) return contracts;
  const verbsField = fieldAt(record.value, "verbs", path);
  if (!verbsField.ok) return verbsField;
  const verbsPath = child(path, "verbs");
  const verbsData = checkJsonData(verbsField.value, verbsPath, true);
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
    const input = parseSchemaAt(inputField.value, child(verbPath, "input"));
    if (!input.ok) return input;
    const outputField = fieldAt(verbRecord.value, "output", verbPath);
    if (!outputField.ok) return outputField;
    const output = parseSchemaAt(outputField.value, child(verbPath, "output"));
    if (!output.ok) return output;
    verbs.push({ name: name.value, description: description.value, input: input.value, output: output.value });
  }
  const first = verbs[0];
  if (first === undefined) return fail(verbsPath, "invalid-value", "At least one verb is required.");
  if (!strictData.ok) return strictData;
  return ok({ id: id.value, contracts: contracts.value, verbs: [first, ...verbs.slice(1)] });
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

function artifactPathAt(value: unknown, path: string): ParseResult<string> {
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

  const schemaField = fieldAt(record.value, "schema", path);
  if (!schemaField.ok) return schemaField;
  const schema = literalAt(schemaField.value, [1] as const, child(path, "schema"));
  if (!schema.ok) return schema;
  const publisherField = fieldAt(record.value, "publisher", path);
  if (!publisherField.ok) return publisherField;
  const publisher = publisherIdAt(publisherField.value, child(path, "publisher"));
  if (!publisher.ok) return publisher;

  const filesField = fieldAt(record.value, "files", path);
  if (!filesField.ok) return filesField;
  const filesPath = child(path, "files");
  const fileArray = arrayAt(filesField.value, filesPath);
  if (!fileArray.ok) return fileArray;
  const files: ArtifactManifest["files"][number][] = [];
  const pathTrie: ManifestPathNode = { children: new Map(), file: false };
  for (let index = 0; index < fileArray.value.length; index++) {
    const filePath = child(filesPath, index);
    const file = recordAt(fileArray.value[index], filePath);
    if (!file.ok) return file;
    const unexpectedFile = onlyFields(file.value, ["path", "sha256", "bytes"], filePath);
    if (unexpectedFile) return unexpectedFile;
    const pathField = fieldAt(file.value, "path", filePath);
    if (!pathField.ok) return pathField;
    const relativePath = artifactPathAt(pathField.value, child(filePath, "path"));
    if (!relativePath.ok) return relativePath;
    const conflict = addManifestPath(pathTrie, relativePath.value);
    if (conflict === "duplicate") return fail(child(filePath, "path"), "invalid-value", "Manifest paths must be unique.");
    if (conflict === "conflict") return fail(child(filePath, "path"), "invalid-value", "A manifest file cannot be a parent directory.");
    const digestField = fieldAt(file.value, "sha256", filePath);
    if (!digestField.ok) return digestField;
    const sha256 = sha256At(digestField.value, child(filePath, "sha256"));
    if (!sha256.ok) return sha256;
    const bytesField = fieldAt(file.value, "bytes", filePath);
    if (!bytesField.ok) return bytesField;
    const bytes = numberAt(bytesField.value, child(filePath, "bytes"), { integer: true, minimum: 0 });
    if (!bytes.ok) return bytes;
    files.push({ path: relativePath.value, sha256: sha256.value, bytes: bytes.value });
  }

  const capabilitiesField = fieldAt(record.value, "capabilities", path);
  if (!capabilitiesField.ok) return capabilitiesField;
  const capabilitiesPath = child(path, "capabilities");
  const capabilitiesRecord = recordAt(capabilitiesField.value, capabilitiesPath);
  if (!capabilitiesRecord.ok) return capabilitiesRecord;
  const capabilities: [string, ArtifactCapability][] = [];
  for (const id of Object.keys(capabilitiesRecord.value)) {
    const capabilityPath = child(capabilitiesPath, id);
    const parsedId = capabilityIdAt(id, capabilityPath);
    if (!parsedId.ok) return parsedId;
    const capability = recordAt(capabilitiesRecord.value[id], capabilityPath);
    if (!capability.ok) return capability;
    const unexpectedCapability = onlyFields(capability.value, ["expose", "contracts"], capabilityPath);
    if (unexpectedCapability) return unexpectedCapability;
    const exposeField = fieldAt(capability.value, "expose", capabilityPath);
    if (!exposeField.ok) return exposeField;
    const expose = textWithoutNulAt(exposeField.value, child(capabilityPath, "expose"), true);
    if (!expose.ok) return expose;
    if (
      expose.value.length > 256 ||
      !/^\.\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(expose.value) ||
      expose.value.slice(2).split("/").some((segment) => segment === "." || segment === "..")
    ) {
      return fail(child(capabilityPath, "expose"), "invalid-value", "Expected a normalized Module Federation expose name.");
    }
    const contractsField = fieldAt(capability.value, "contracts", capabilityPath);
    if (!contractsField.ok) return contractsField;
    const contracts = parseContractVersionsAt(contractsField.value, child(capabilityPath, "contracts"));
    if (!contracts.ok) return contracts;
    capabilities.push([id, nullPrototype({ expose: expose.value, contracts: contracts.value })]);
  }

  const kernelsField = fieldAt(record.value, "kernels", path);
  if (!kernelsField.ok) return kernelsField;
  const kernelsPath = child(path, "kernels");
  const kernelArray = arrayAt(kernelsField.value, kernelsPath);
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
    capabilities: dictionary(capabilities),
    kernels,
  });
}

export const parseProviderCapabilitiesJson = jsonParser(parseProviderCapabilities);
export const parseOfferJson = jsonParser(parseOffer);
export const parseCapabilityDescriptorJson = jsonParser(parseCapabilityDescriptor);
export const parseArtifactManifestJson = jsonParser(parseArtifactManifest);
export const parseMountGrantJson = jsonParser(parseMountGrant);
