import type { CapabilityDescriptor, JsonValue, ParseResult } from "./types.ts";
import { parseCapabilityDescriptor } from "./capabilities.ts";
import { sha256At } from "./identifiers.ts";
import {
  arrayAt, checkJsonData, child, dictionary, fail, jsonParser, literalAt,
  numberAt, ok, onlyFields, recordAt, stringAt,
} from "./validation.ts";

export interface ApplicationServiceReference {
  readonly host: string;
  readonly name: string;
}

export interface ApplicationServiceRequest {
  readonly name: string;
  readonly capability: string;
  readonly creation?: string;
  readonly release?: string;
  readonly contractVersion?: number;
  readonly configuration?: JsonValue;
  readonly resources?: Readonly<Record<string, string>>;
  readonly dependencies?: Readonly<Record<string, ApplicationServiceReference>>;
}

export interface ApplicationServiceInfo extends ApplicationServiceReference {
  readonly capability: string;
  readonly release: string;
  readonly contractVersion: number;
  readonly descriptor: CapabilityDescriptor;
}

export interface ApplicationHostDescription {
  readonly id: string;
  readonly kind: "local" | "worker" | "http" | "peer" | "guest";
  readonly resources: readonly string[];
}

interface ApplicationMessageHeader { readonly schema: 1; readonly id: string; }

export type ApplicationHostRequest = ApplicationMessageHeader & (
  | { readonly operation: "describe" }
  | { readonly operation: "create"; readonly request: ApplicationServiceRequest }
  | { readonly operation: "cancel-create"; readonly name: string; readonly creation: string }
  | { readonly operation: "inspect" | "close"; readonly name: string }
  | { readonly operation: "invoke" | "stream-open"; readonly name: string; readonly verb: string; readonly input: JsonValue }
  | { readonly operation: "stream-next" | "stream-cancel"; readonly cursor: string }
  | { readonly operation: "retain" | "release"; readonly name: string; readonly owner: ApplicationServiceReference }
  | { readonly operation: "cancel" | "shutdown" }
);

export type ApplicationStreamItem = { readonly done: true } | { readonly done: false; readonly value: JsonValue };

export type ApplicationHostResponse = ApplicationMessageHeader & (
  | { readonly ok: true; readonly result: JsonValue }
  | { readonly ok: false; readonly error: {
    readonly name: string; readonly message: string; readonly code?: string; readonly creationRefused?: true;
  } }
);

function nameAt(value: unknown, path: string): ParseResult<string> {
  const parsed = stringAt(value, path, true);
  if (!parsed.ok) return parsed;
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(parsed.value)
    ? parsed
    : fail(path, "invalid-value", "Expected a safe application name of at most 128 characters.");
}

function capabilityAt(value: unknown, path: string): ParseResult<string> {
  const parsed = nameAt(value, path);
  if (!parsed.ok) return parsed;
  return /^[A-Za-z]/.test(parsed.value) ? parsed : fail(path, "invalid-value", "A capability id must start with a letter.");
}

function uuidAt(value: unknown, path: string, purpose: "creation" | "stream"): ParseResult<string> {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)
    ? ok(value) : fail(path, "invalid-value", `Expected a version 4 application ${purpose} UUID.`);
}

function checkedRecord(value: unknown, fields: readonly string[], path = "$") {
  const data = checkJsonData(value, path);
  if (!data.ok) return data;
  const record = recordAt(data.value, path);
  if (!record.ok) return record;
  const unexpected = onlyFields(record.value, fields, path);
  return unexpected ?? record;
}

export function parseApplicationStreamCursor(value: unknown): ParseResult<string> {
  return uuidAt(value, "$", "stream");
}

export function parseApplicationStreamItem(value: unknown): ParseResult<ApplicationStreamItem> {
  const record = checkedRecord(value, ["done", "value"]);
  if (!record.ok) return record;
  if (record.value.done === true) {
    const extra = onlyFields(record.value, ["done"], "$");
    return extra ?? ok({ done: true });
  }
  if (record.value.done !== false) return fail("$.done", "invalid-value", "Expected a boolean stream completion status.");
  const item = checkJsonData(record.value.value, "$.value");
  return item.ok ? ok({ done: false, value: item.value }) : item;
}

export function parseApplicationServiceReference(value: unknown): ParseResult<ApplicationServiceReference> {
  const record = checkedRecord(value, ["host", "name"]);
  if (!record.ok) return record;
  const host = nameAt(record.value.host, "$.host");
  if (!host.ok) return host;
  const name = nameAt(record.value.name, "$.name");
  return name.ok ? ok({ host: host.value, name: name.value }) : name;
}

export function parseApplicationServiceRequest(value: unknown): ParseResult<ApplicationServiceRequest> {
  const record = checkedRecord(value, ["name", "capability", "creation", "release", "contractVersion", "configuration", "resources", "dependencies"]);
  if (!record.ok) return record;
  const name = nameAt(record.value.name, "$.name");
  if (!name.ok) return name;
  const capability = capabilityAt(record.value.capability, "$.capability");
  if (!capability.ok) return capability;
  const creation = Object.hasOwn(record.value, "creation") ? uuidAt(record.value.creation, "$.creation", "creation") : ok(undefined);
  if (!creation.ok) return creation;
  let release: string | undefined;
  if (Object.hasOwn(record.value, "release")) {
    const parsed = sha256At(record.value.release, "$.release");
    if (!parsed.ok) return parsed;
    release = parsed.value;
  }
  let contractVersion: number | undefined;
  if (Object.hasOwn(record.value, "contractVersion")) {
    const parsed = numberAt(record.value.contractVersion, "$.contractVersion", { integer: true, minimum: 1 });
    if (!parsed.ok) return parsed;
    contractVersion = parsed.value;
  }
  let configuration: JsonValue | undefined;
  if (Object.hasOwn(record.value, "configuration")) {
    const parsed = checkJsonData(record.value.configuration, "$.configuration");
    if (!parsed.ok) return parsed;
    configuration = parsed.value;
  }
  let resources: Record<string, string> | undefined;
  if (Object.hasOwn(record.value, "resources")) {
    const parsed = recordAt(record.value.resources, "$.resources");
    if (!parsed.ok) return parsed;
    if (Object.keys(parsed.value).length > 128) return fail("$.resources", "invalid-value", "At most 128 resources are allowed.");
    resources = dictionary<string>([]);
    for (const [key, value] of Object.entries(parsed.value)) {
      const alias = nameAt(key, child("$.resources", key));
      if (!alias.ok) return alias;
      const resource = nameAt(value, child("$.resources", key));
      if (!resource.ok) return resource;
      resources[key] = resource.value;
    }
  }
  let dependencies: Record<string, ApplicationServiceReference> | undefined;
  if (Object.hasOwn(record.value, "dependencies")) {
    const parsed = recordAt(record.value.dependencies, "$.dependencies");
    if (!parsed.ok) return parsed;
    if (Object.keys(parsed.value).length > 128) return fail("$.dependencies", "invalid-value", "At most 128 dependencies are allowed.");
    dependencies = dictionary<ApplicationServiceReference>([]);
    for (const [key, value] of Object.entries(parsed.value)) {
      const alias = nameAt(key, child("$.dependencies", key));
      if (!alias.ok) return alias;
      const dependency = parseApplicationServiceReference(value);
      if (!dependency.ok) return dependency;
      dependencies[key] = dependency.value;
    }
  }
  return ok({
    name: name.value, capability: capability.value,
    ...(creation.value === undefined ? {} : { creation: creation.value }),
    ...(release === undefined ? {} : { release }),
    ...(contractVersion === undefined ? {} : { contractVersion }),
    ...(configuration === undefined ? {} : { configuration }),
    ...(resources === undefined ? {} : { resources }),
    ...(dependencies === undefined ? {} : { dependencies }),
  });
}

export function parseApplicationServiceInfo(value: unknown): ParseResult<ApplicationServiceInfo> {
  const record = checkedRecord(value, ["host", "name", "capability", "release", "contractVersion", "descriptor"]);
  if (!record.ok) return record;
  const host = nameAt(record.value.host, "$.host");
  if (!host.ok) return host;
  const name = nameAt(record.value.name, "$.name");
  if (!name.ok) return name;
  const capability = capabilityAt(record.value.capability, "$.capability");
  if (!capability.ok) return capability;
  const release = sha256At(record.value.release, "$.release");
  if (!release.ok) return release;
  const version = numberAt(record.value.contractVersion, "$.contractVersion", { integer: true, minimum: 1 });
  if (!version.ok) return version;
  const descriptor = parseCapabilityDescriptor(record.value.descriptor);
  if (!descriptor.ok) return descriptor;
  if (descriptor.value.id !== capability.value || descriptor.value.contract !== version.value) {
    return fail("$.descriptor", "invalid-value", "The descriptor must match the service capability and contract version.");
  }
  return ok({ host: host.value, name: name.value, capability: capability.value, release: release.value,
    contractVersion: version.value, descriptor: descriptor.value });
}

export function parseApplicationHostDescription(value: unknown): ParseResult<ApplicationHostDescription> {
  const record = checkedRecord(value, ["id", "kind", "resources"]);
  if (!record.ok) return record;
  const id = nameAt(record.value.id, "$.id");
  if (!id.ok) return id;
  const kind = literalAt(record.value.kind, ["local", "worker", "http", "peer", "guest"] as const, "$.kind");
  if (!kind.ok) return kind;
  const resources = arrayAt(record.value.resources, "$.resources");
  if (!resources.ok) return resources;
  if (resources.value.length > 128) return fail("$.resources", "invalid-value", "At most 128 resources are allowed.");
  const names: string[] = [];
  for (const [index, value] of resources.value.entries()) {
    const parsed = nameAt(value, child("$.resources", index));
    if (!parsed.ok) return parsed;
    if (names.includes(parsed.value)) return fail(child("$.resources", index), "invalid-value", "Resource names must be unique.");
    names.push(parsed.value);
  }
  return ok({ id: id.value, kind: kind.value, resources: names });
}

export function parseApplicationHostRequest(value: unknown): ParseResult<ApplicationHostRequest> {
  const record = checkedRecord(value, ["schema", "id", "operation", "request", "name", "verb", "input", "owner", "creation", "cursor"]);
  if (!record.ok) return record;
  const schema = literalAt(record.value.schema, [1] as const, "$.schema");
  if (!schema.ok) return schema;
  const id = nameAt(record.value.id, "$.id");
  if (!id.ok) return id;
  const operation = literalAt(record.value.operation, ["describe", "create", "cancel-create", "inspect", "invoke", "close", "retain", "release",
    "stream-open", "stream-next", "stream-cancel", "cancel", "shutdown"] as const, "$.operation");
  if (!operation.ok) return operation;
  const base = { schema: schema.value, id: id.value };
  const fields = ["schema", "id", "operation"];
  if (operation.value === "describe" || operation.value === "cancel" || operation.value === "shutdown") {
    const extra = onlyFields(record.value, fields, "$");
    return extra ?? ok({ ...base, operation: operation.value });
  }
  if (operation.value === "create") {
    const extra = onlyFields(record.value, [...fields, "request"], "$");
    if (extra) return extra;
    const request = parseApplicationServiceRequest(record.value.request);
    return request.ok ? ok({ ...base, operation: operation.value, request: request.value }) : request;
  }
  if (operation.value === "stream-next" || operation.value === "stream-cancel") {
    const extra = onlyFields(record.value, [...fields, "cursor"], "$");
    if (extra) return extra;
    const cursor = uuidAt(record.value.cursor, "$.cursor", "stream");
    return cursor.ok ? ok({ ...base, operation: operation.value, cursor: cursor.value }) : cursor;
  }
  const name = nameAt(record.value.name, "$.name");
  if (!name.ok) return name;
  if (operation.value === "cancel-create") {
    const extra = onlyFields(record.value, [...fields, "name", "creation"], "$");
    if (extra) return extra;
    const creation = uuidAt(record.value.creation, "$.creation", "creation");
    return creation.ok ? ok({ ...base, operation: operation.value, name: name.value, creation: creation.value }) : creation;
  }
  if (operation.value === "inspect" || operation.value === "close") {
    const extra = onlyFields(record.value, [...fields, "name"], "$");
    return extra ?? ok({ ...base, operation: operation.value, name: name.value });
  }
  if (operation.value === "invoke" || operation.value === "stream-open") {
    const extra = onlyFields(record.value, [...fields, "name", "verb", "input"], "$");
    if (extra) return extra;
    const verb = stringAt(record.value.verb, "$.verb", true);
    if (!verb.ok) return verb;
    const input = checkJsonData(record.value.input, "$.input");
    return input.ok ? ok({ ...base, operation: operation.value, name: name.value, verb: verb.value, input: input.value }) : input;
  }
  const extra = onlyFields(record.value, [...fields, "name", "owner"], "$");
  if (extra) return extra;
  const owner = parseApplicationServiceReference(record.value.owner);
  return owner.ok ? ok({ ...base, operation: operation.value, name: name.value, owner: owner.value }) : owner;
}

export function parseApplicationHostResponse(value: unknown): ParseResult<ApplicationHostResponse> {
  const record = checkedRecord(value, ["schema", "id", "ok", "result", "error"]);
  if (!record.ok) return record;
  const schema = literalAt(record.value.schema, [1] as const, "$.schema");
  if (!schema.ok) return schema;
  const id = nameAt(record.value.id, "$.id");
  if (!id.ok) return id;
  if (record.value.ok === true) {
    const extra = onlyFields(record.value, ["schema", "id", "ok", "result"], "$");
    if (extra) return extra;
    const result = checkJsonData(record.value.result, "$.result");
    return result.ok ? ok({ schema: schema.value, id: id.value, ok: true, result: result.value }) : result;
  }
  if (record.value.ok !== false) return fail("$.ok", "invalid-value", "Expected a boolean result status.");
  const extra = onlyFields(record.value, ["schema", "id", "ok", "error"], "$");
  if (extra) return extra;
  const error = checkedRecord(record.value.error, ["name", "message", "code", "creationRefused"], "$.error");
  if (!error.ok) return error;
  const name = stringAt(error.value.name, "$.error.name", true);
  if (!name.ok) return name;
  const message = stringAt(error.value.message, "$.error.message");
  if (!message.ok) return message;
  if (name.value.length > 128 || message.value.length > 4096) return fail("$.error", "invalid-value", "Error text exceeds its limit.");
  let code: string | undefined;
  if (Object.hasOwn(error.value, "code")) {
    const parsed = nameAt(error.value.code, "$.error.code");
    if (!parsed.ok) return parsed;
    code = parsed.value;
  }
  if (Object.hasOwn(error.value, "creationRefused") && error.value.creationRefused !== true) {
    return fail("$.error.creationRefused", "invalid-value", "Expected true for a confirmed create refusal.");
  }
  return ok({ schema: schema.value, id: id.value, ok: false, error: { name: name.value, message: message.value,
    ...(code === undefined ? {} : { code }), ...(error.value.creationRefused === true ? { creationRefused: true } : {}) } });
}

export const parseApplicationServiceReferenceJson = jsonParser(parseApplicationServiceReference);
export const parseApplicationServiceRequestJson = jsonParser(parseApplicationServiceRequest);
export const parseApplicationServiceInfoJson = jsonParser(parseApplicationServiceInfo);
export const parseApplicationHostDescriptionJson = jsonParser(parseApplicationHostDescription);
export const parseApplicationHostRequestJson = jsonParser(parseApplicationHostRequest);
export const parseApplicationHostResponseJson = jsonParser(parseApplicationHostResponse);
