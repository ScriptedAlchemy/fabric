import type { JsonValue, ParseError, ParseResult } from "./types.ts";

export type UnknownRecord = Record<string, unknown>;
export type Failure = Extract<ParseResult<never>, { readonly ok: false }>;

export const MAX_STRING_LENGTH = 65_536;
export const MAX_KEY_LENGTH = 256;
const MAX_JSON_DEPTH = 64;
const MAX_JSON_NODES = 10_000;
export const MAX_JSON_BYTES = 16 * 1024 * 1024;

export function ok<T>(value: T): ParseResult<T> {
  return { ok: true, value };
}

export function fail(
  path: string,
  code: ParseError["code"],
  message: string,
): Failure {
  return { ok: false, error: { kind: "parse-error", path, code, message } };
}

export function child(path: string, key: string | number): string {
  return typeof key === "number" ? `${path}[${key}]` : `${path}.${key}`;
}

export function dictionary<T>(entries: Iterable<readonly [string, T]>): Record<string, T> {
  const result: Record<string, T> = Object.create(null);
  for (const [key, value] of entries) result[key] = value;
  return result;
}

export function checkJsonData(value: unknown, path = "$", shallow = false): ParseResult<JsonValue> {
  let nodes = 0;
  const ancestors = new Set<object>();

  function check(value: unknown, path: string, depth: number): ParseResult<JsonValue> {
    if (depth > MAX_JSON_DEPTH) return fail(path, "invalid-value", `Input exceeds the depth limit of ${MAX_JSON_DEPTH}.`);
    if (++nodes > MAX_JSON_NODES) return fail(path, "invalid-value", `Input exceeds the node limit of ${MAX_JSON_NODES}.`);
    if (value === null || typeof value === "boolean" || typeof value === "string") return ok(value);
    if (typeof value === "number") {
      if (!Number.isFinite(value)) return fail(path, "invalid-type", "Expected a JSON value.");
      return ok(value === 0 ? 0 : value);
    }
    if (typeof value !== "object") return fail(path, "invalid-type", "Expected a JSON value.");
    if (ancestors.has(value)) return fail(path, "invalid-value", "Input must not contain cycles.");

    const array = Array.isArray(value);
    const prototype: unknown = Object.getPrototypeOf(value);
    if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) {
      return fail(path, "invalid-type", "Expected a plain JSON object or array.");
    }
    const keys = Reflect.ownKeys(value);
    if (array && value.length + 1 !== keys.length) {
      return fail(path, "invalid-type", "Expected a dense array with indexed properties only.");
    }

    const result: JsonValue[] | Record<string, JsonValue> = array
      ? []
      : prototype === null
        ? Object.create(null)
        : {};
    ancestors.add(value);
    try {
      for (const key of keys) {
        if (array && key === "length") continue;
        if (typeof key !== "string") return fail(path, "invalid-type", "JSON object keys must be strings.");
        const index = array ? Number(key) : undefined;
        const keyPath = child(path, index ?? key);
        if (array && (String(index) !== key || !Number.isInteger(index) || index! < 0 || index! >= value.length)) {
          return fail(child(path, key), "unexpected-field", "Arrays must contain indexed data only.");
        }
        if (key.length > MAX_KEY_LENGTH) {
          return fail(keyPath, "invalid-value", `Object keys must contain at most ${MAX_KEY_LENGTH} characters.`);
        }
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) {
          return fail(keyPath, "invalid-type", "Expected an own enumerable data property.");
        }
        const checked = shallow ? ok(descriptor.value as JsonValue) : check(descriptor.value, keyPath, depth + 1);
        if (!checked.ok) return checked;
        if (array) (result as JsonValue[])[index!] = checked.value;
        else {
          Object.defineProperty(result, key, {
            value: checked.value,
            enumerable: true,
            configurable: true,
            writable: true,
          });
        }
      }
      return ok(result as JsonValue);
    } finally {
      ancestors.delete(value);
    }
  }

  try {
    const checked = check(value, path, 0);
    if (!checked.ok || shallow || value === null || typeof value !== "object") return checked;
    // Reflection can make a proxy look plain. Structured clone rejects proxies.
    structuredClone(value);
    return checked;
  } catch {
    return fail(path, "invalid-value", "Input could not be read as plain JSON data.");
  }
}

export function jsonParser<T>(parse: (value: unknown) => ParseResult<T>): (text: string) => ParseResult<T> {
  return (text) => {
    if (typeof text !== "string") return fail("$", "invalid-type", "Expected JSON text.");
    if (text.length > MAX_JSON_BYTES ||
      (text.length > MAX_JSON_BYTES / 3 && new TextEncoder().encode(text).length > MAX_JSON_BYTES)) {
      return fail("$", "invalid-value", `JSON text exceeds ${MAX_JSON_BYTES} UTF-8 bytes.`);
    }
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return fail("$", "invalid-value", "Invalid JSON text.");
    }
    return parse(value);
  };
}

export function recordAt(value: unknown, path: string): ParseResult<UnknownRecord> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return fail(path, "invalid-type", "Expected an object.");
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    return fail(path, "invalid-type", "Expected a plain object.");
  }
  return ok(value as UnknownRecord);
}

export function fieldAt(record: UnknownRecord, key: string, path: string): ParseResult<unknown> {
  const fieldPath = child(path, key);
  if (!Object.hasOwn(record, key)) return fail(fieldPath, "missing-field", "Field is required.");
  return ok(record[key]);
}

export function onlyFields(
  record: UnknownRecord,
  allowed: readonly string[],
  path: string,
): Failure | undefined {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      return fail(child(path, key), "unexpected-field", "Field is not valid here.");
    }
  }
  return undefined;
}

export function stringAt(
  value: unknown,
  path: string,
  nonEmpty = false,
  maxLength = MAX_STRING_LENGTH,
): ParseResult<string> {
  if (typeof value !== "string") return fail(path, "invalid-type", "Expected a string.");
  if (nonEmpty && value.length === 0) return fail(path, "invalid-value", "String must not be empty.");
  if (value.length > maxLength) {
    return fail(path, "invalid-value", `String must contain at most ${maxLength} characters.`);
  }
  return ok(value);
}

export function textWithoutNulAt(value: unknown, path: string, nonEmpty = false): ParseResult<string> {
  const text = stringAt(value, path, nonEmpty);
  if (!text.ok) return text;
  return text.value.includes("\0")
    ? fail(path, "invalid-value", "String must not contain NUL.")
    : text;
}

export function booleanAt(value: unknown, path: string): ParseResult<boolean> {
  return typeof value === "boolean"
    ? ok(value)
    : fail(path, "invalid-type", "Expected a boolean.");
}

export function numberAt(
  value: unknown,
  path: string,
  options: { integer?: boolean; minimum?: number; maximum?: number } = {},
): ParseResult<number> {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fail(path, "invalid-type", "Expected a finite number.");
  }
  if (options.integer && !Number.isSafeInteger(value)) {
    return fail(path, "invalid-value", "Expected a safe integer.");
  }
  if (options.minimum !== undefined && value < options.minimum) {
    return fail(path, "invalid-value", `Expected a value of at least ${options.minimum}.`);
  }
  if (options.maximum !== undefined && value > options.maximum) {
    return fail(path, "invalid-value", `Expected a value of at most ${options.maximum}.`);
  }
  return ok(value === 0 ? 0 : value);
}

export function arrayAt(value: unknown, path: string): ParseResult<readonly unknown[]> {
  return Array.isArray(value)
    ? ok(value)
    : fail(path, "invalid-type", "Expected an array.");
}

export function literalAt<const T extends string | number>(
  value: unknown,
  allowed: readonly T[],
  path: string,
): ParseResult<T> {
  for (const candidate of allowed) {
    if (value === candidate) return ok(candidate);
  }
  return fail(path, "invalid-value", `Expected one of: ${allowed.join(", ")}.`);
}

export function stringArrayAt(value: unknown, path: string): ParseResult<readonly string[]> {
  const array = arrayAt(value, path);
  if (!array.ok) return array;
  const result: string[] = [];
  for (let index = 0; index < array.value.length; index++) {
    const parsed = textWithoutNulAt(array.value[index], child(path, index));
    if (!parsed.ok) return parsed;
    result.push(parsed.value);
  }
  return ok(result);
}

export function optionalStringField(
  record: UnknownRecord,
  key: string,
  path: string,
): ParseResult<string | undefined> {
  if (!Object.hasOwn(record, key)) return ok(undefined);
  return stringAt(record[key], child(path, key), true);
}
