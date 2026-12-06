export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function field(value: unknown, key: string): unknown {
  return value != null ? Reflect.get(Object(value), key) : undefined;
}

export function parseLegacyJson(text: string): unknown {
  return JSON.parse(text);
}
