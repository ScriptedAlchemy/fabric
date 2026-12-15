import { randomUUID } from "node:crypto";
import { validateAgainstSchema } from "@fabric/contract";
import type { JsonValue, ParseResult } from "@fabric/contract";
import { field } from "@fabric/contract/wire";
import {
  parseApplicationHostDescription, parseApplicationHostRequest, parseApplicationHostResponse,
  parseApplicationServiceInfo,
} from "@fabric/contract/application";
import type { ApplicationHostDescription, ApplicationHostRequest, ApplicationHostResponse } from "@fabric/contract/application";
import type { ApplicationHost, ApplicationServiceInfo } from "./types.ts";
import { ApplicationCreateNotSent, createBeforeDispatch } from "./errors.ts";

export const DEFAULT_MESSAGE_BYTES = 1024 * 1024;
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_PENDING = 256;

export function parsed<T>(result: ParseResult<T>): T {
  if (!result.ok) throw new TypeError(`${result.error.path}: ${result.error.message}`);
  return result.value;
}

/** A create that carries a creation identity, whose dispatch the caller must know about. */
export function managedCreate(request: ApplicationHostRequest): boolean {
  return request.operation === "create" && request.request.creation !== undefined;
}

export function hostDescription(host: ApplicationHost): ApplicationHostDescription {
  return parsed(parseApplicationHostDescription({ id: host.id, kind: host.kind, resources: [...host.resources] }));
}

export function positiveLimit(value: number | undefined, fallback: number, name: string): number {
  const limit = value ?? fallback;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 2 ** 31 - 1) throw new TypeError(`${name} must be a positive safe integer no larger than 2^31 - 1`);
  return limit;
}

export function messageLimits(options: { readonly maxMessageBytes?: number | undefined; readonly maxPending?: number | undefined }) {
  return {
    maxBytes: positiveLimit(options.maxMessageBytes, DEFAULT_MESSAGE_BYTES, "maxMessageBytes"),
    maxPending: positiveLimit(options.maxPending, DEFAULT_MAX_PENDING, "maxPending"),
  };
}

export function messageText(value: unknown, maxBytes: number): string {
  const text = JSON.stringify(value);
  if (text === undefined || Buffer.byteLength(text) > maxBytes) throw new RangeError(`Application message exceeds ${maxBytes} bytes`);
  return text;
}

export function responseValue(response: ApplicationHostResponse, id: string): JsonValue {
  if (response.id !== id) throw new Error("Application response has a different request id");
  if (response.ok) return response.result;
  const error = new Error(response.error.message);
  error.name = response.error.name;
  if (response.error.code !== undefined) Object.defineProperty(error, "code", { value: response.error.code, enumerable: true });
  if (response.error.creationRefused) throw new ApplicationCreateNotSent(error);
  throw error;
}

export function resultResponse(id: string, value: unknown): ApplicationHostResponse {
  return parsed(parseApplicationHostResponse({ schema: 1, id, ok: true, result: value }));
}

export function errorResponse(id: string, cause: unknown): ApplicationHostResponse {
  let message = "Application request failed";
  let name = "Error";
  let code: string | undefined;
  const creationRefused = cause instanceof ApplicationCreateNotSent;
  if (cause instanceof ApplicationCreateNotSent) cause = cause.cause;
  try {
    message = (cause instanceof Error ? cause.message : String(cause)).slice(0, 4096).toWellFormed();
    if (cause instanceof Error) name = cause.name.slice(0, 128).toWellFormed() || "Error";
    const candidate = field(cause, "code");
    if (typeof candidate === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(candidate)) code = candidate;
  } catch { /* An error thrown by trusted plugin code can itself have throwing getters. */ }
  return { schema: 1, id, ok: false, error: { name, message, ...(code === undefined ? {} : { code }),
    ...(creationRefused ? { creationRefused: true } : {}) } };
}

export async function dispatchApplicationRequest(host: ApplicationHost, request: ApplicationHostRequest, signal: AbortSignal): Promise<ApplicationHostResponse> {
  createBeforeDispatch(managedCreate(request), () => signal.throwIfAborted());
  let result: unknown;
  switch (request.operation) {
    case "describe": result = hostDescription(host); break;
    case "create": result = parsed(parseApplicationServiceInfo(await host.create(request.request, { signal }))); break;
    case "cancel-create":
      if (host.cancelCreate === undefined) throw new Error("The host cannot reconcile an uncertain application create");
      await host.cancelCreate(request.name, request.creation);
      result = null;
      break;
    case "inspect": result = parsed(parseApplicationServiceInfo(await host.inspect(request.name))); break;
    case "invoke": result = await host.invoke(request.name, request.verb, request.input, { signal }); break;
    case "close": await host.close(request.name); result = null; break;
    case "retain": await host.retain(request.name, request.owner, { signal }); result = null; break;
    case "release": await host.release(request.name, request.owner, { signal }); result = null; break;
    case "cancel":
    case "shutdown": throw new TypeError("This is a transport control message");
  }
  return resultResponse(request.id, result);
}

export interface ApplicationExchange {
  (request: ApplicationHostRequest, signal?: AbortSignal): Promise<JsonValue>;
}

/** Lifecycle belongs to the adapter: HTTP disconnects, while a worker owns its host. */
export function remoteApplicationHost(
  description: ApplicationHostDescription,
  kind: Exclude<ApplicationHost["kind"], "local">,
  exchange: ApplicationExchange,
  disconnect: () => void | Promise<void>,
): ApplicationHost {
  const services = new Map<string, ApplicationServiceInfo>();
  const lifetime = new AbortController();
  let disposed: Promise<void> | undefined;
  let closing = false;

  async function request(fields: Record<string, unknown>, signal?: AbortSignal, managedCreate = false): Promise<JsonValue> {
    const message = createBeforeDispatch(managedCreate, () => {
      lifetime.signal.throwIfAborted();
      if (closing) throw new Error("Application host connection is closing");
      signal?.throwIfAborted();
      return parsed(parseApplicationHostRequest({ schema: 1, id: randomUUID(), ...fields }));
    });
    return exchange(message, signal === undefined ? lifetime.signal : AbortSignal.any([lifetime.signal, signal]));
  }

  function info(value: unknown, name: string): ApplicationServiceInfo {
    const service = parsed(parseApplicationServiceInfo(value));
    if (service.host !== description.id || service.name !== name) throw new Error("Application response names a different service or host");
    const previous = services.get(name);
    if (previous !== undefined && (previous.release !== service.release || previous.capability !== service.capability || previous.contractVersion !== service.contractVersion)) {
      throw new Error("Application service identity changed; existing observers cannot follow a new release");
    }
    services.set(name, service);
    return service;
  }

  async function inspect(name: string, signal?: AbortSignal): Promise<ApplicationServiceInfo> {
    return info(await request({ operation: "inspect", name }, signal), name);
  }

  async function empty(fields: Record<string, unknown>, signal?: AbortSignal): Promise<void> {
    if (await request(fields, signal) !== null) throw new TypeError(`Application ${String(fields.operation)} returned an unexpected result`);
  }

  return {
    id: description.id,
    kind,
    resources: Object.freeze([...description.resources]),
    async create(spec, options = {}) {
      const service = info(await request({ operation: "create", request: spec }, options.signal, spec.creation !== undefined), spec.name);
      if (service.capability !== spec.capability || (spec.release !== undefined && spec.release !== service.release) ||
        (spec.contractVersion !== undefined && spec.contractVersion !== service.contractVersion)) {
        throw new Error("Application response does not match the requested capability, release, or contract");
      }
      return service;
    },
    cancelCreate: (name, creation) => empty({ operation: "cancel-create", name, creation }),
    inspect,
    async invoke(name, verb, input, options = {}) {
      options.signal?.throwIfAborted();
      const service = services.get(name) ?? await inspect(name, options.signal);
      const contract = service.descriptor.verbs.find(entry => entry.name === verb);
      if (contract === undefined) throw new TypeError(`Unknown application verb ${verb}`);
      const validated = parsed(validateAgainstSchema(contract.input, input));
      const result = await request({ operation: "invoke", name, verb, input: validated }, options.signal);
      return parsed(validateAgainstSchema(contract.output, result));
    },
    close: name => empty({ operation: "close", name }),
    retain: (name, owner, options = {}) => empty({ operation: "retain", name, owner }, options.signal),
    release: (name, owner, options = {}) => empty({ operation: "release", name, owner }, options.signal),
    dispose() {
      if (disposed === undefined) {
        closing = true;
        disposed = Promise.resolve().then(disconnect).then(() => {
          lifetime.abort(new Error("Application host connection is closed"));
        }, error => {
          closing = false;
          disposed = undefined;
          throw error;
        });
      }
      return disposed;
    },
  };
}
