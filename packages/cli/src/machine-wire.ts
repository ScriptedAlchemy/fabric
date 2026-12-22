/** What a function's guest process and its caller say to each other. This file travels in every call's bundle. */

/** The largest reply. Send more as a file. */
export const replyLimit = 4 << 20;

/** A terminal hides what is between these, so `fabric logs` stays readable. JSON never contains the escape byte. */
export const replyStart = (nonce: string) => `\x1b_fabric:${nonce}:`;
export const replyEnd = "\x1b\\";

export interface WireError {
  name: string;
  message: string;
  stack?: string;
  cause?: WireThrown;
  /** The error's own fields that JSON can carry, such as `code`. */
  fields?: Record<string, unknown>;
}
export type WireThrown = { error: WireError } | { value: unknown };
export type Reply = { type: "yield"; value: unknown } | { type: "return"; value?: unknown } | { type: "throw"; thrown: WireThrown };

/** Refuse a value that would arrive as something else, instead of changing it silently. */
export function requireJson(value: unknown, path: string, above: readonly object[] = []): void {
  if (value === null || typeof value === "string" || typeof value === "boolean" || Number.isFinite(value)) return;
  if (typeof value === "object") {
    if (above.includes(value)) throw new TypeError(`${path} refers to itself. Functions on a machine exchange JSON values.`);
    const inside = [...above, value];
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) requireJson(value[i], `${path}[${i}]`, inside);
      return;
    }
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype === null || Object.getPrototypeOf(prototype) === null) {
      for (const [key, item] of Object.entries(value)) if (item !== undefined) requireJson(item, `${path}.${key}`, inside);
      return;
    }
  }
  const kind = typeof value === "object" ? `a ${value.constructor?.name ?? "class instance"}` : typeof value === "number" ? String(value) : typeof value;
  throw new TypeError(`${path} is ${kind}. Functions on a machine exchange JSON values.`);
}

function isJson(value: unknown) {
  try { requireJson(value, "value"); return true; }
  catch { return false; }
}

const described = ["name", "message", "stack", "cause"];

export function encodeThrown(thrown: unknown, depth = 0): WireThrown {
  if (!(thrown instanceof Error)) return { value: isJson(thrown) ? thrown : String(thrown) };
  const fields = Object.fromEntries(Object.entries(thrown).filter(([key, value]) => !described.includes(key) && isJson(value)));
  return { error: {
    name: String(thrown.name), message: String(thrown.message),
    ...(typeof thrown.stack === "string" && { stack: thrown.stack }),
    ...(thrown.cause !== undefined && depth < 8 && { cause: encodeThrown(thrown.cause, depth + 1) }),
    ...(Object.keys(fields).length && { fields }),
  } };
}
