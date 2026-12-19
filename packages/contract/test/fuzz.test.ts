import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import * as api from "../src/index.ts";
import { checkJsonData, decodeJsonText } from "../src/validation.ts";
import type { ParseResult } from "../src/index.ts";
import {
  artifactManifest,
  capabilityDescriptor,
  doneOutcome,
  guestJob,
  guestReceipt,
  offer,
  processReceipt,
  providerCapabilities,
} from "./fixtures.ts";

type Parser = (value: unknown) => ParseResult<unknown>;
type JsonParser = (text: string) => ParseResult<unknown>;

function parser(name: string): Parser {
  const candidate: unknown = Reflect.get(api, name);
  assert.equal(typeof candidate, "function", `${name} is exported`);
  return candidate as Parser;
}

function jsonParser(name: string): JsonParser {
  const candidate: unknown = Reflect.get(api, `${name}Json`);
  assert.equal(typeof candidate, "function", `${name}Json is exported`);
  return candidate as JsonParser;
}

const cases = [
  ["parseExportName", "fixtures"],
  ["parseJobId", "job-123"],
  ["parseProviderId", `SHA256:${"b".repeat(64)}`],
  ["parsePublisherId", `SHA256:${"c".repeat(64)}`],
  ["parseReleaseName", `fabric_${"a".repeat(64)}`],
  ["parseSha256", "a".repeat(64)],
  ["parseWorkspaceName", "rspack"],
  ["parseWorkspacePath", "/workspace/rspack/src"],
  ["parseJob", guestJob],
  ["parseReceipt", guestReceipt],
  ["parseReceipt", processReceipt],
  ["parseJobOutcome", doneOutcome],
  ["parseOffer", offer],
  ["parseProviderCapabilities", providerCapabilities],
  ["parseCapabilityDescriptor", capabilityDescriptor],
  ["parseArtifactManifest", artifactManifest],
] as const;

function objects(root: unknown): Record<string, unknown>[] {
  const found: Record<string, unknown>[] = [];
  const seen = new Set<object>();
  function visit(value: unknown) {
    if (typeof value !== "object" || value === null || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
    } else {
      found.push(value as Record<string, unknown>);
      for (const item of Object.values(value)) visit(item);
    }
  }
  visit(root);
  return found;
}

function mutateString(valid: string, iteration: number): unknown {
  const at = iteration % Math.max(1, valid.length);
  switch (iteration % 8) {
    case 0:
      return null;
    case 1:
      return `${valid.slice(0, at)}a${valid.slice(at + 1)}`;
    case 2:
      return valid.slice(0, -1);
    case 3:
      return `${valid}a`;
    case 4:
      return `${valid.slice(0, at)}=${valid.slice(at)}`;
    case 5:
      return valid.toUpperCase();
    case 6:
      return ` ${valid}`;
    default:
      return valid.slice(1);
  }
}

function mutate(valid: unknown, iteration: number): unknown {
  if (typeof valid === "string") return mutateString(valid, iteration);
  if (typeof valid !== "object" || valid === null) {
    const primitives = [null, 42, true, {}, [], "a".repeat(100_000)];
    return primitives[iteration % primitives.length];
  }
  const copy = structuredClone(valid);
  const targets = objects(copy);
  const target = targets[iteration % targets.length]!;
  const keys = Object.keys(target);
  const key = keys[iteration % Math.max(1, keys.length)];
  switch (iteration % 7) {
    case 0:
      if (key !== undefined) delete target[key];
      else target.missing = null;
      break;
    case 1:
      if (key !== undefined) target[key] = { wrong: [42] };
      break;
    case 2:
      target.unexpected = true;
      break;
    case 3:
      target[key ?? "changed"] = [null, true, 42, "text"];
      break;
    case 4: {
      let deep: unknown = { end: true };
      for (let index = 0; index < 80; index++) deep = { nested: deep };
      target.deep = deep;
      break;
    }
    case 5:
      target[key ?? "huge"] = "x".repeat(100_000);
      break;
    case 6:
      Object.defineProperty(target, "__proto__", {
        enumerable: true,
        configurable: true,
        writable: true,
        value: { polluted: true },
      });
      break;
  }
  return copy;
}

function checkAccepted(name: string, result: ParseResult<unknown>, iteration: number) {
  if (!result.ok) {
    assert.equal(result.error.kind, "parse-error");
    assert.equal(typeof result.error.path, "string");
    return;
  }
  const text = JSON.stringify(result.value);
  assert.equal(typeof text, "string", `${name} produced non-JSON output at mutation ${iteration}`);
  const fromText = jsonParser(name)(text);
  assert.equal(fromText.ok, true, `${name}Json rejected parser output at mutation ${iteration}`);
  if (fromText.ok) assert.deepEqual(fromText.value, result.value, `${name} changed at mutation ${iteration}`);
  const again = parser(name)(result.value);
  assert.equal(again.ok, true, `${name} rejected its own output at mutation ${iteration}`);
  if (again.ok) assert.deepEqual(again.value, result.value, `${name} was not idempotent at mutation ${iteration}`);
}

for (const [name, valid] of cases) {
  test(`fuzz ${name}: 2,000 plain JSON mutations and JSON texts are total and stable`, () => {
    const parseValue = parser(name);
    const parseJson = jsonParser(name);
    let accepted = 0;
    let grammarRejections = 0;
    for (let iteration = 0; iteration < 2_000; iteration++) {
      const input = mutate(valid, iteration);
      const text = JSON.stringify(input);
      assert.equal(typeof text, "string", `mutation ${iteration} is JSON text`);
      for (const [inputKind, run] of [
        ["value", () => parseValue(input)],
        ["text", () => parseJson(text)],
        ["value", () => {
          const decoded = decodeJsonText(text);
          return decoded.ok ? parseValue(decoded.value) : decoded;
        }],
      ] as const) {
        let result: ParseResult<unknown>;
        try {
          result = run();
        } catch (error) {
          assert.fail(`${name} threw for ${inputKind} at mutation ${iteration}: ${String(error)}`);
        }
        checkAccepted(name, result, iteration);
        if (inputKind === "value" && result.ok) accepted += 1;
        if (
          inputKind === "value" &&
          !result.ok &&
          typeof input === "string" &&
          result.error.code === "invalid-value"
        ) {
          grammarRejections += 1;
        }
      }
    }
    if (typeof valid === "string") {
      assert.ok(accepted > 0, `${name} never accepted a mutated identifier`);
      assert.ok(grammarRejections > 0, `${name} never applied its grammar to a string`);
    }
  });
}

test("the one plain-data check rejects every non-JSON value class", () => {
  const symbolKey = Symbol("not-json");
  class ClassInstance {}
  const samples: [string, unknown][] = [
    ["typed array", new Uint8Array([1, 2])],
    ["proxy", new Proxy({ value: 1 }, {})],
    ["accessor", Object.defineProperty({}, "value", { enumerable: true, get: () => 1 })],
    ["symbol key", { value: 1, [symbolKey]: true }],
    ["sparse array", new Array(1)],
    ["class instance", new ClassInstance()],
  ];
  for (const [name, value] of samples) {
    assert.equal(checkJsonData(value).ok, false, `${name} was accepted`);
  }
});
