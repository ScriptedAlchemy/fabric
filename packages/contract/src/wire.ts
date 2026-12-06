export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function field(value: unknown, key: PropertyKey): unknown {
  // Error and protocol objects can have symbolic or inherited fields.
  return value != null ? Reflect.get(Object(value), key) : undefined;
}
