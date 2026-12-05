import type { ParseError, ParseResult } from "./types.ts";

export type UnknownRecord = Record<string, unknown>;
export type Failure = Extract<ParseResult<never>, { readonly ok: false }>;

export const MAX_STRING_LENGTH = 65_536;
export const MAX_KEY_LENGTH = 256;
export const MAX_SNAPSHOT_DEPTH = 64;
export const MAX_SNAPSHOT_NODES = 10_000;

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

interface SnapshotState {
  nodes: number;
  readonly ancestors: Set<object>;
}

function snapshotFailure(path: string, message: string): Failure {
  return fail(path, "invalid-value", message);
}

function arrayIndex(key: string, length: number): number | undefined {
  if (key === "") return undefined;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length && String(index) === key
    ? index
    : undefined;
}

function snapshotAt(value: unknown, path: string, depth: number, state: SnapshotState): ParseResult<unknown> {
  try {
    if (depth > MAX_SNAPSHOT_DEPTH) return snapshotFailure(path, `Input exceeds the depth limit of ${MAX_SNAPSHOT_DEPTH}.`);
    state.nodes++;
    if (state.nodes > MAX_SNAPSHOT_NODES) return snapshotFailure(path, `Input exceeds the node limit of ${MAX_SNAPSHOT_NODES}.`);
    if (value === null || typeof value !== "object") return ok(value);
    if (value instanceof Uint8Array) return ok(new Uint8Array(value));
    if (state.ancestors.has(value)) return snapshotFailure(path, "Input must not contain cycles.");

    const array = Array.isArray(value);
    const prototype: unknown = Object.getPrototypeOf(value);
    if (!array && prototype !== Object.prototype && prototype !== null) {
      return fail(path, "invalid-type", "Expected a plain object.");
    }
    const keys = Object.keys(value);
    const length = array ? (value as unknown[]).length : keys.length;
    if (length > MAX_SNAPSHOT_NODES) return snapshotFailure(path, `Input exceeds the node limit of ${MAX_SNAPSHOT_NODES}.`);

    state.ancestors.add(value);
    try {
      if (array) {
        for (const key of keys) {
          if (arrayIndex(key, length) === undefined) {
            return fail(child(path, key), "unexpected-field", "Arrays must contain indexed data only.");
          }
        }
        const result: unknown[] = [];
        result.length = length;
        for (let index = 0; index < length; index++) {
          const itemPath = child(path, index);
          const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
          if (descriptor === undefined) {
            result[index] = undefined;
            continue;
          }
          if (!("value" in descriptor)) return fail(itemPath, "invalid-type", "Expected an own enumerable data property.");
          const item = snapshotAt(descriptor.value, itemPath, depth + 1, state);
          if (!item.ok) return item;
          result[index] = item.value;
        }
        return ok(result);
      }

      const result: UnknownRecord = Object.create(null);
      for (const key of keys) {
        const keyPath = child(path, key);
        if (key.length > MAX_KEY_LENGTH) {
          return snapshotFailure(keyPath, `Object keys must contain at most ${MAX_KEY_LENGTH} characters.`);
        }
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (descriptor === undefined) return snapshotFailure(keyPath, "Object changed during snapshotting.");
        if (!("value" in descriptor)) return fail(keyPath, "invalid-type", "Expected an own enumerable data property.");
        const item = snapshotAt(descriptor.value, keyPath, depth + 1, state);
        if (!item.ok) return item;
        result[key] = item.value;
      }
      return ok(result);
    } finally {
      state.ancestors.delete(value);
    }
  } catch {
    return fail(path, "invalid-value", "Input could not be read as plain data.");
  }
}

export function snapshotInput(value: unknown): ParseResult<unknown> {
  return snapshotAt(value, "$", 0, { nodes: 0, ancestors: new Set() });
}

export function recordAt(value: unknown, path: string): ParseResult<UnknownRecord> {
  if (typeof value !== "object" || value === null || Array.isArray(value) || value instanceof Uint8Array) {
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

export function stringAt(value: unknown, path: string, nonEmpty = false): ParseResult<string> {
  if (typeof value !== "string") return fail(path, "invalid-type", "Expected a string.");
  if (nonEmpty && value.length === 0) return fail(path, "invalid-value", "String must not be empty.");
  if (value.length > MAX_STRING_LENGTH) {
    return fail(path, "invalid-value", `String must contain at most ${MAX_STRING_LENGTH} characters.`);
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
  return ok(value);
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
