import type { ParseError, ParseResult } from "./types.ts";

export type UnknownRecord = Record<string, unknown>;
export type Failure = Extract<ParseResult<never>, { readonly ok: false }>;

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

export function recordAt(value: unknown, path: string): ParseResult<UnknownRecord> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return fail(path, "invalid-type", "Expected an object.");
  }
  if (!(value instanceof Uint8Array)) return ok(value as UnknownRecord);
  return fail(path, "invalid-type", "Expected an object.");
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
  return ok(value);
}

export function booleanAt(value: unknown, path: string): ParseResult<boolean> {
  return typeof value === "boolean"
    ? ok(value)
    : fail(path, "invalid-type", "Expected a boolean.");
}

export function numberAt(
  value: unknown,
  path: string,
  options: { integer?: boolean; minimum?: number } = {},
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
  for (const [index, item] of array.value.entries()) {
    const parsed = stringAt(item, child(path, index));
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
