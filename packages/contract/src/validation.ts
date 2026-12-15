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
    if (value === null || typeof value === "boolean") return ok(value);
    if (typeof value === "string") {
      return value.isWellFormed() ? ok(value) : fail(path, "invalid-value", "Expected well-formed Unicode text.");
    }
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

    const result: JsonValue[] | Record<string, JsonValue> = array ? [] : dictionary<JsonValue>([]);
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
        if (!key.isWellFormed()) return fail(keyPath, "invalid-value", "Object keys must contain well-formed Unicode text.");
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

function canonicalDecimal(token: string): string {
  const negative = token.startsWith("-");
  const unsigned = negative ? token.slice(1) : token;
  const exponentMarker = unsigned.search(/[eE]/);
  const mantissa = exponentMarker < 0 ? unsigned : unsigned.slice(0, exponentMarker);
  let exponent = exponentMarker < 0 ? 0 : Number(unsigned.slice(exponentMarker + 1));
  const point = mantissa.indexOf(".");
  if (point >= 0) exponent -= mantissa.length - point - 1;
  let digits = mantissa.replace(".", "").replace(/^0+/, "");
  if (digits.length === 0) return "0";
  const trailing = digits.length - digits.replace(/0+$/, "").length;
  digits = digits.slice(0, digits.length - trailing);
  exponent += trailing;
  return `${negative ? "-" : ""}${digits}e${exponent}`;
}

/** Validate the JSON text before JSON.parse constructs a value from it. */
export function decodeJsonText(text: string, { maxBytes = MAX_JSON_BYTES, maxNodes = MAX_JSON_NODES }: {
  readonly maxBytes?: number; readonly maxNodes?: number;
} = {}): ParseResult<JsonValue> {
  if (typeof text !== "string") return fail("$", "invalid-type", "Expected JSON text.");
  if (text.length > maxBytes ||
    (text.length > maxBytes / 3 && new TextEncoder().encode(text).length > maxBytes)) {
    return fail("$", "invalid-value", `JSON text exceeds ${maxBytes} UTF-8 bytes.`);
  }

  let offset = 0;
  let nodes = 0;
  const numberPattern = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

  function invalid(): never {
    throw new SyntaxError("Invalid strict JSON text.");
  }

  function whitespace(): void {
    while (offset < text.length) {
      const code = text.charCodeAt(offset);
      if (code !== 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) break;
      offset++;
    }
  }

  function hex4(): number {
    if (offset + 4 > text.length) invalid();
    const digits = text.slice(offset, offset + 4);
    if (!/^[0-9A-Fa-f]{4}$/.test(digits)) invalid();
    offset += 4;
    return Number.parseInt(digits, 16);
  }

  function stringToken(): string {
    if (text[offset] !== '"') invalid();
    offset++;
    let chunkStart = offset;
    let decoded = "";
    while (offset < text.length) {
      const code = text.charCodeAt(offset);
      if (code === 0x22) {
        decoded += text.slice(chunkStart, offset);
        offset++;
        if (!decoded.isWellFormed()) invalid();
        return decoded;
      }
      if (code < 0x20) invalid();
      if (code === 0x5c) {
        decoded += text.slice(chunkStart, offset);
        offset++;
        const escape = text[offset++];
        if (escape === "u") {
          const first = hex4();
          if (first >= 0xd800 && first <= 0xdbff) {
            if (text[offset] !== "\\" || text[offset + 1] !== "u") invalid();
            offset += 2;
            const second = hex4();
            if (second < 0xdc00 || second > 0xdfff) invalid();
            decoded += String.fromCharCode(first, second);
          } else {
            if (first >= 0xdc00 && first <= 0xdfff) invalid();
            decoded += String.fromCharCode(first);
          }
        } else {
          const replacements: Record<string, string> = {
            '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t",
          };
          const replacement = replacements[escape ?? ""];
          if (replacement === undefined) invalid();
          decoded += replacement;
        }
        chunkStart = offset;
        continue;
      }
      if (code >= 0xd800 && code <= 0xdbff) {
        const second = text.charCodeAt(offset + 1);
        if (second < 0xdc00 || second > 0xdfff) invalid();
        offset += 2;
        continue;
      }
      if (code >= 0xdc00 && code <= 0xdfff) invalid();
      offset++;
    }
    invalid();
  }

  function value(depth: number): void {
    if (depth > MAX_JSON_DEPTH) invalid();
    if (++nodes > maxNodes) invalid();
    whitespace();
    const first = text[offset];
    if (first === '"') {
      stringToken();
      return;
    }
    if (first === "{") {
      offset++;
      whitespace();
      const names = new Set<string>();
      if (text[offset] === "}") {
        offset++;
        return;
      }
      while (offset < text.length) {
        const name = stringToken();
        if (names.has(name)) invalid();
        names.add(name);
        whitespace();
        if (text[offset++] !== ":") invalid();
        value(depth + 1);
        whitespace();
        if (text[offset] === "}") {
          offset++;
          return;
        }
        if (text[offset++] !== ",") invalid();
        whitespace();
      }
      invalid();
    }
    if (first === "[") {
      offset++;
      whitespace();
      if (text[offset] === "]") {
        offset++;
        return;
      }
      while (offset < text.length) {
        value(depth + 1);
        whitespace();
        if (text[offset] === "]") {
          offset++;
          return;
        }
        if (text[offset++] !== ",") invalid();
      }
      invalid();
    }
    if (text.startsWith("true", offset)) {
      offset += 4;
      return;
    }
    if (text.startsWith("false", offset)) {
      offset += 5;
      return;
    }
    if (text.startsWith("null", offset)) {
      offset += 4;
      return;
    }
    numberPattern.lastIndex = offset;
    const match = numberPattern.exec(text);
    if (match === null) invalid();
    const token = match[0];
    offset += token.length;
    const number = Number(token);
    if (!Number.isFinite(number) || canonicalDecimal(token) !== canonicalDecimal(String(number))) invalid();
  }

  try {
    value(0);
    whitespace();
    if (offset !== text.length) invalid();
    return ok(JSON.parse(text));
  } catch {
    return fail("$", "invalid-value", "Invalid strict JSON text.");
  }
}

export function jsonParser<T>(parse: (value: unknown) => ParseResult<T>): (text: string) => ParseResult<T> {
  return (text) => {
    const decoded = decodeJsonText(text);
    return decoded.ok ? parse(decoded.value) : decoded;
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

/** Parse a required field at its own path, reporting a missing field first. */
export function requiredAt<T>(
  record: UnknownRecord,
  key: string,
  path: string,
  parse: (value: unknown, path: string) => ParseResult<T>,
): ParseResult<T> {
  const field = fieldAt(record, key, path);
  return field.ok ? parse(field.value, child(path, key)) : field;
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
  if (!value.isWellFormed()) return fail(path, "invalid-value", "Expected well-formed Unicode text.");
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
