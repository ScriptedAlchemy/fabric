import assert from "node:assert/strict";
import test from "node:test";
import * as api from "../src/index.ts";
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

function parser(name: string): Parser {
  const candidate: unknown = Reflect.get(api, name);
  assert.equal(typeof candidate, "function", `${name} is exported`);
  return candidate as Parser;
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

function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state += 0x6d2b79f5;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function objects(root: unknown): Record<string, unknown>[] {
  const found: Record<string, unknown>[] = [];
  const seen = new Set<object>();
  function visit(value: unknown) {
    if (typeof value !== "object" || value === null || value instanceof Uint8Array || seen.has(value)) return;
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

function mutate(valid: unknown, iteration: number): unknown {
  if (typeof valid !== "object" || valid === null) {
    const primitives = [undefined, null, 42, true, {}, [], "a".repeat(100_000)];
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
      else target.missing = undefined;
      break;
    case 1:
      if (key !== undefined) target[key] = { wrong: [42] };
      break;
    case 2:
      target.unexpected = true;
      break;
    case 3: {
      const throwingKey = key ?? "throwing";
      Object.defineProperty(target, throwingKey, {
        enumerable: true,
        configurable: true,
        get() { throw new Error("fuzz accessor"); },
      });
      break;
    }
    case 4: {
      let deep: unknown = { end: true };
      for (let index = 0; index < 80; index++) deep = { nested: deep };
      target.deep = deep;
      break;
    }
    case 5:
      if (key !== undefined) target[key] = "x".repeat(100_000);
      else target.huge = "x".repeat(100_000);
      break;
    case 6:
      Object.defineProperty(target, "__proto__", { enumerable: true, configurable: true, writable: true, value: { polluted: true } });
      break;
  }
  if (iteration % 29 === 0) {
    const revoked = Proxy.revocable(copy, {});
    revoked.revoke();
    return revoked.proxy;
  }
  return copy;
}

for (const [index, [name, valid]] of cases.entries()) {
  test(`fuzz ${name}: 2,000 malformed mutations never throw and accepted values re-parse equally`, () => {
    const parse = parser(name);
    const next = random(0xfab1c + index);
    for (let iteration = 0; iteration < 2_000; iteration++) {
      const input = mutate(valid, iteration + Math.floor(next() * 7));
      let result: ParseResult<unknown>;
      try {
        result = parse(input);
      } catch (error) {
        assert.fail(`${name} threw at mutation ${iteration}: ${String(error)}`);
      }
      if (result.ok) {
        const again = parse(result.value);
        assert.equal(again.ok, true, `${name} rejected its own output at mutation ${iteration}`);
        if (again.ok) assert.deepEqual(again.value, result.value, `${name} output changed at mutation ${iteration}`);
      } else {
        assert.equal(result.error.kind, "parse-error");
        assert.equal(typeof result.error.path, "string");
      }
    }
  });
}
