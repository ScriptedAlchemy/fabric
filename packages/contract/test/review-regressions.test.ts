import assert from "node:assert/strict";
import test from "node:test";
import {
  negotiateContract,
  parseCapabilityDescriptor,
  parseJob,
  parseJobOutcome,
  parseOffer,
  parseProviderCapabilities,
  parseReceipt,
  parseWorkspacePath,
} from "../src/index.ts";
import type { NegotiationResult, ParseResult } from "../src/index.ts";
import { decodeJsonText } from "../src/validation.ts";
import {
  capabilityDescriptor,
  doneOutcome,
  guestJob,
  guestReceipt,
  offer,
  providerCapabilities,
} from "./fixtures.ts";

function decoded(text: string): unknown {
  const result = decodeJsonText(text);
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

function rejected(result: ParseResult<unknown> | NegotiationResult, path?: string) {
  assert.equal(result.ok, false);
  if (!result.ok && path !== undefined && "path" in result.error) assert.equal(result.error.path, path);
}

function descriptorWith(input: unknown, output: unknown = { type: "object" }) {
  return {
    ...capabilityDescriptor,
    verbs: [{ ...capabilityDescriptor.verbs[0]!, input, output }],
  };
}

test("finding 1: structured parsers reject hostile objects without throwing", () => {
  const parsers = [parseJob, parseReceipt, parseJobOutcome, parseOffer, parseProviderCapabilities, parseCapabilityDescriptor];
  const samples = [guestJob, guestReceipt, doneOutcome, offer, providerCapabilities, capabilityDescriptor] as const;
  for (const [index, parser] of parsers.entries()) {
    const sample = samples[index]!;
    const key = Object.keys(sample)[0]!;
    const hostile = Object.defineProperty({ ...sample }, key, {
      enumerable: true,
      get() { throw new Error("accessor input"); },
    });
    rejected(parser(hostile));
  }

  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  rejected(parseOffer(revoked.proxy));
  rejected(parseJob({ ...guestJob, args: Object.assign(["valid"], { entries: null }) }));

  let reads = 0;
  rejected(parseJob({
    ...guestJob,
    get input() { reads++; return reads === 1 ? "valid" : 44; },
  }), "$.input");
  assert.equal(reads, 0, "accessors are not data properties and are never invoked");

  let deep: unknown = { type: "object" };
  for (let index = 0; index < 10_000; index++) deep = { nested: deep };
  rejected(parseCapabilityDescriptor(descriptorWith(deep)));
});

test("finding 2: every open-key dictionary has a null prototype", () => {
  const job = parseJob({ ...guestJob, env: decoded('{"__proto__":"safe"}') });
  assert.equal(job.ok, true);
  if (job.ok) {
    assert.equal(Object.getPrototypeOf(job.value.env), null);
    assert.equal(job.value.env?.toString, undefined);
    assert.equal(job.value.env?.__proto__, "safe");
  }

  const capabilities = parseProviderCapabilities({
    ...providerCapabilities,
    contracts: decoded('{"__proto__":[1]}'),
  });
  assert.equal(capabilities.ok, true);
  if (capabilities.ok) {
    assert.equal(Object.getPrototypeOf(capabilities.value.contracts), null);
    assert.equal(capabilities.value.contracts.constructor, undefined);
    assert.deepEqual(capabilities.value.contracts.__proto__, [1]);
  }

  const descriptor = parseCapabilityDescriptor(descriptorWith({
    type: "object",
    properties: decoded('{"__proto__":{"type":"string"}}'),
  }));
  assert.equal(descriptor.ok, true);
  if (descriptor.ok) {
    const schema = descriptor.value.verbs[0]!.input;
    assert.equal(Object.getPrototypeOf(schema), null);
    assert.equal(Reflect.get(schema, "constructor"), undefined);
    if (schema.type === "object") {
      assert.equal(Object.getPrototypeOf(schema.properties), null);
      assert.equal(Object.getPrototypeOf(Reflect.get(schema.properties ?? {}, "__proto__")), null);
    } else {
      assert.fail("Expected an object schema.");
    }
  }
});

test("finding 5: negotiation bounds and validates both version lists", () => {
  const versions = Array.from({ length: 64 }, (_, index) => index + 1);
  assert.deepEqual(negotiateContract(versions, [...versions].reverse()), { ok: true, version: 64 });
  rejected(negotiateContract([...versions, 65], versions));
  rejected(negotiateContract([Number.NaN], [Number.NaN]));
  rejected(negotiateContract([1, 1], [1]));
  rejected(parseCapabilityDescriptor({ ...capabilityDescriptor, contracts: versions.concat(65) }), "$.contracts");
  rejected(parseProviderCapabilities({
    ...providerCapabilities,
    contracts: { "fabric.run": versions.concat(65) },
  }), "$.contracts.fabric.run");
});

test("finding 6: descriptor schemas are complete and errors follow field order", () => {
  rejected(parseCapabilityDescriptor(descriptorWith({ type: 4, required: 17 }, false)), "$.verbs[0].input.type");
  rejected(parseCapabilityDescriptor({ ...capabilityDescriptor, verbs: [] }), "$.verbs");
  rejected(parseCapabilityDescriptor(descriptorWith({ type: "object", required: 17 })), "$.verbs[0].input.required");
  rejected(parseCapabilityDescriptor(descriptorWith({ type: "array" })), "$.verbs[0].input.items");
  rejected(parseCapabilityDescriptor(descriptorWith({ type: "string", items: { type: "string" } })), "$.verbs[0].input.items");
  rejected(parseCapabilityDescriptor(descriptorWith({ enum: [] })), "$.verbs[0].input.enum");
  rejected(parseCapabilityDescriptor(descriptorWith({ type: "object", properties: { name: { type: "string" } }, required: ["missing"] })), "$.verbs[0].input.required[0]");

  const schemas = [
    { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
    { type: "string", nullable: true },
    { type: "number" },
    { type: "integer" },
    { type: "boolean" },
    { type: "array", items: { enum: ["one", "two"] } },
  ];
  for (const schema of schemas) assert.equal(parseCapabilityDescriptor(descriptorWith(schema)).ok, true);
});

test("finding 7: parsers reject values their consumers cannot use", () => {
  rejected(parseJob({ ...guestJob, command: "bad\0command" }), "$.command");
  rejected(parseJob({ ...guestJob, args: ["bad\0argument"] }), "$.args[0]");
  rejected(parseJob({ ...guestJob, env: { "BAD\0KEY": "value" } }), "$.env.BAD\0KEY");
  rejected(parseJob({ ...guestJob, env: { KEY: "bad\0value" } }), "$.env.KEY");
  rejected(parseJob({
    ...guestJob,
    mounts: [
      { export: "one", at: "/work", mode: "ro" },
      { export: "two", at: "/work", mode: "rw" },
    ],
  }), "$.mounts[1].at");
  rejected(parseWorkspacePath("/workspace/bad name/src"));
  rejected(parseWorkspacePath(`/workspace/${"a".repeat(65)}/src`));
  rejected(parseCapabilityDescriptor({ ...capabilityDescriptor, id: "a".repeat(129) }), "$.id");
  rejected(parseJobOutcome({ ...doneOutcome, exitCode: -1 }), "$.exitCode");
  rejected(parseJobOutcome({ ...doneOutcome, exitCode: 256 }), "$.exitCode");
  rejected(parseJobOutcome({ ...doneOutcome, exitCode: 1.5 }), "$.exitCode");
  assert.equal(parseJobOutcome({ ...doneOutcome, exitCode: 255 }).ok, true);
});

test("finding 9: dictionaries must be plain objects", () => {
  rejected(parseJob({ ...guestJob, env: new Date() }), "$.env");
  rejected(parseProviderCapabilities({ ...providerCapabilities, contracts: new Date() }), "$.contracts");
});
