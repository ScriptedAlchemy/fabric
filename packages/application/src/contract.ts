import { parseCapabilityDescriptor, validateAgainstSchema } from "@fabric/contract";
import type { CapabilityDescriptor, JsonSchema, JsonValue } from "@fabric/contract";
import { ApplicationError } from "./errors.ts";

const schemas = new WeakSet<object>();
const verbs = new WeakSet<object>();
const contracts = new WeakSet<object>();
const reservedVerbs = new Set(["invoke", "stream", "close", "then"]);

export function isReservedVerb(name: string): boolean {
  return reservedVerbs.has(name);
}

export function isReservedHandleName(name: string): boolean {
  return isReservedVerb(name) || name === "detach" || name === "info" || name === "local";
}

export type SchemaFailure = "invalid-input" | "invalid-output";

/** A local value and the Fabric descriptor schema that carries it. */
export interface Schema<T> {
  readonly schema: JsonSchema;
  decode(value: unknown, code: SchemaFailure): T;
}

export interface Unary<I, O> {
  readonly input: Schema<I>;
  readonly output: Schema<O>;
  readonly description?: string;
  readonly stream?: never;
}

/** A verb that yields items on demand. `output` describes one item. */
export interface Stream<I, O> {
  readonly input: Schema<I>;
  readonly output: Schema<O>;
  readonly description?: string;
  readonly stream: true;
}

export type Verb<I = unknown, O = unknown> = Unary<I, O> | Stream<I, O>;

export interface ApplicationContract<
  Id extends string = string,
  Version extends number = number,
  Verbs extends object = Record<string, Verb>,
> {
  readonly id: Id;
  readonly version: Version;
  readonly verbs: Verbs;
  readonly descriptor: CapabilityDescriptor;
  /** True when the parsed live descriptor is the compiled one, including verb order and descriptions. */
  accepts(live: unknown): boolean;
}

function tracked(set: WeakSet<object>, value: unknown): boolean {
  return typeof value === "object" && value !== null && set.has(value);
}

export function isApplicationContract(value: unknown): value is ApplicationContract {
  return tracked(contracts, value);
}

function invalid(code: SchemaFailure | "invalid-contract" | "unsupported-schema", message: string): never {
  throw new ApplicationError(code, message);
}

function compiledSchema(schema: JsonSchema): JsonSchema {
  const parsed = parseCapabilityDescriptor({
    id: "schema.check",
    contract: 1,
    verbs: [{ name: "value", description: "Schema check.", input: schema, output: { type: "boolean" } }],
  });
  if (!parsed.ok) invalid("invalid-contract", `${parsed.error.path}: ${parsed.error.message}`);
  const verb = parsed.value.verbs[0];
  if (verb === undefined) invalid("invalid-contract", "Schema compilation produced no verb.");
  return verb.input;
}

function checked<T>(
  schema: JsonSchema,
  value: unknown,
  code: SchemaFailure,
  accept: (value: JsonValue) => T | undefined,
  expected: string,
): T {
  const parsed = validateAgainstSchema(schema, value);
  if (!parsed.ok) invalid(code, `${parsed.error.path}: ${parsed.error.message}`);
  const decoded = accept(parsed.value);
  if (decoded === undefined) invalid(code, expected);
  return decoded;
}

function createSchema<T>(
  wire: JsonSchema,
  decode: (compiled: JsonSchema, value: unknown, code: SchemaFailure) => T,
): Schema<T> {
  const compiled = compiledSchema(wire);
  freezeWire(compiled);
  const value: Schema<T> = { schema: compiled, decode: (input, code) => decode(compiled, input, code) };
  schemas.add(value);
  return Object.freeze(value);
}

function isSchema(value: unknown): value is Schema<unknown> {
  return tracked(schemas, value);
}

function requireSchema(value: unknown, label: string): Schema<unknown> {
  if (!isSchema(value)) {
    invalid("unsupported-schema", `${label} must be built with the Fabric schema helpers. Refinements, unions, and open records are not wire schemas.`);
  }
  return value;
}

const isInteger = globalThis.Number.isInteger;
const isFiniteNumber = globalThis.Number.isFinite;

export const Int: Schema<number> = createSchema({ type: "integer" }, (compiled, value, code) => checked(
  compiled, value, code, item => typeof item === "number" && isInteger(item) ? item : undefined, "Expected an integer.",
));

export const Number: Schema<number> = createSchema({ type: "number" }, (compiled, value, code) => checked(
  compiled, value, code, item => typeof item === "number" && isFiniteNumber(item) ? item : undefined, "Expected a number.",
));

export const String: Schema<string> = createSchema({ type: "string" }, (compiled, value, code) => checked(
  compiled, value, code, item => typeof item === "string" ? item : undefined, "Expected a string.",
));

export const Boolean: Schema<boolean> = createSchema({ type: "boolean" }, (compiled, value, code) => checked(
  compiled, value, code, item => typeof item === "boolean" ? item : undefined, "Expected a boolean.",
));

/**
 * JSON null. The descriptor dialect has no null type, so the wire schema is a nullable object.
 * Decoding accepts only null; generic validation of that schema also accepts an empty object.
 */
export const Null: Schema<null> = createSchema({ type: "object", nullable: true }, (compiled, value, code) => checked(
  compiled, value, code, item => item === null ? item : undefined, "Expected null.",
));

export function nullable<T>(inner: Schema<T>): Schema<T | null> {
  const schemaValue = requireSchema(inner, "nullable()");
  if (schemaValue.schema.nullable === true) invalid("unsupported-schema", "This schema already includes null.");
  return createSchema({ ...schemaValue.schema, nullable: true }, (_compiled, value, code) => {
    if (value === null) return null;
    return inner.decode(value, code);
  });
}

export function array<T>(items: Schema<T>): Schema<readonly T[]> {
  requireSchema(items, "array()");
  return createSchema({ type: "array", items: items.schema }, (compiled, value, code) => {
    const list = checked(
      compiled, value, code,
      (item): readonly JsonValue[] | undefined => Array.isArray(item) ? item : undefined,
      "Expected an array.",
    );
    return list.map(item => items.decode(item, code));
  });
}

export function enumeration<const Values extends readonly [string, ...string[]]>(values: Values): Schema<Values[number]> {
  const entries = [...values];
  return createSchema({ enum: entries }, (compiled, value, code) => checked(
    compiled,
    value,
    code,
    item => typeof item === "string" ? entries.find(entry => entry === item) : undefined,
    "Expected one of the enum strings.",
  ));
}

type StructValue<Fields> = { readonly [K in keyof Fields]: Fields[K] extends Schema<infer Value> ? Value : never };

export function struct<const Fields>(
  fields: Fields & Record<string, Schema<unknown>>,
): Schema<StructValue<Fields>> {
  const fieldsSnapshot = Object.entries(fields).map(([key, field]) => [key, requireSchema(field, `struct().${key}`)] as const);
  const wire: JsonSchema = {
    type: "object",
    properties: Object.fromEntries(fieldsSnapshot.map(([key, field]) => [key, field.schema])),
    required: fieldsSnapshot.map(([key]) => key),
  };
  return createSchema(wire, (compiled, value, code) => {
    const record = checked(
      compiled,
      value,
      code,
      item => {
        if (item === null || typeof item !== "object" || Array.isArray(item)) return undefined;
        return item;
      },
      "Expected an object.",
    );
    const entries = fieldsSnapshot.map(([key, field]) => [key, field.decode(Reflect.get(record, key), code)] as const);
    return Object.fromEntries(entries) as StructValue<Fields>;
  });
}

function isVerb(value: unknown): value is Verb {
  return tracked(verbs, value);
}

export function applicationVerb(contract: ApplicationContract, name: string): Verb | undefined {
  if (!Object.hasOwn(contract.verbs, name)) return undefined;
  const verb: unknown = Reflect.get(contract.verbs, name);
  return isVerb(verb) ? verb : undefined;
}

function declared<V extends Verb>(helper: string, result: string, verb: V): V {
  requireSchema(verb.input, `${helper} input`);
  requireSchema(verb.output, `${helper} ${result}`);
  if (verb.description !== undefined && (typeof verb.description !== "string" || verb.description.length === 0)) {
    invalid("invalid-contract", "A verb description must be a non-empty string.");
  }
  verbs.add(verb);
  return Object.freeze(verb);
}

export function unary<I, O>(input: Schema<I>, output: Schema<O>, description?: string): Unary<I, O> {
  return declared("unary()", "output", { input, output, ...(description === undefined ? {} : { description }) });
}

/** A verb whose result is an async iterable. Each item is checked against `item` as it is pulled. */
export function stream<I, O>(input: Schema<I>, item: Schema<O>, description?: string): Stream<I, O> {
  return declared("stream()", "item", { input, output: item, stream: true, ...(description === undefined ? {} : { description }) });
}

function stable(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") return isFiniteNumber(value) ? JSON.stringify(value) : "";
  if (typeof value !== "object") return "";
  if (Array.isArray(value)) return `[${value.map(item => stable(item)).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map(key => `${JSON.stringify(key)}:${stable(Reflect.get(value, key))}`).join(",")}}`;
}

function freezeWire(value: unknown): void {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return;
  for (const key of Object.keys(value)) freezeWire(Reflect.get(value, key));
  Object.freeze(value);
}

export function capability<const Id extends string, const Version extends number, const Verbs extends object>(
  id: Id,
  version: Version,
  declarations: Verbs & Record<string, Verb>,
): ApplicationContract<Id, Version, Verbs> {
  const verbsSnapshot = Object.freeze({ ...declarations });
  const names = Object.keys(verbsSnapshot);
  if (names.length === 0) invalid("invalid-contract", "A capability needs at least one verb.");
  const listed = names.map(name => {
    const verb = verbsSnapshot[name];
    if (!isVerb(verb)) invalid("unsupported-schema", `${name} must be built with unary() or stream().`);
    if (isReservedVerb(name)) invalid("invalid-contract", `${name} is reserved by the release ABI.`);
    const description = verb.description ?? name;
    return { name, description, input: verb.input.schema, output: verb.output.schema, ...(verb.stream === true ? { stream: true } : {}) };
  });
  const parsed = parseCapabilityDescriptor({ id, contract: version, verbs: listed });
  if (!parsed.ok) invalid("invalid-contract", `${parsed.error.path}: ${parsed.error.message}`);
  freezeWire(parsed.value);
  const contract: ApplicationContract<Id, Version, Verbs> = {
    id, version, verbs: verbsSnapshot, descriptor: parsed.value,
    accepts(live) {
      const candidate = parseCapabilityDescriptor(live);
      return candidate.ok && stable(candidate.value) === stable(parsed.value);
    },
  };
  contracts.add(contract);
  return Object.freeze(contract);
}
