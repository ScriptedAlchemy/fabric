import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_PUBLISHED_CAPABILITIES_PER_RELEASE,
  MAX_PUBLISHED_RELEASES,
  parseProviderCapabilities,
  parsePublishedReleases,
} from "../src/capabilities.ts";
import { providerCapabilities, publisherId } from "./fixtures.ts";

const digest = "d".repeat(64);
const secondDigest = "e".repeat(64);
const capabilities = {
  "fabric.example": { expose: "./example", contract: 2 },
  "acme.tools": { expose: "./tools/index", contract: 7 },
};

const release = {
  publisher: publisherId,
  artifactManifest: digest,
  capabilities,
};

test("parsePublishedReleases accepts sealed release summaries and preserves capability bindings", () => {
  const result = parsePublishedReleases([release]);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.value.length, 1);
    assert.deepEqual(
      Object.fromEntries(Object.entries(result.value[0]!.capabilities).map(([name, value]) => [name, { ...value }])),
      capabilities,
    );
    assert.equal(result.value[0]?.publisher, publisherId);
    assert.equal(result.value[0]?.artifactManifest, digest);
  }
});

test("provider capabilities carry validated published release summaries", () => {
  const result = parseProviderCapabilities({ ...providerCapabilities, publishedReleases: [release] });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.value.publishedReleases?.[0]?.artifactManifest, digest);
    assert.deepEqual(
      Object.fromEntries(Object.entries(result.value.publishedReleases![0]!.capabilities).map(([name, value]) => [name, { ...value }])),
      capabilities,
    );
  }
});

test("parsePublishedReleases rejects malformed release advertisements", () => {
  const invalid: readonly (readonly [unknown, string])[] = [
    [[{ ...release, extra: true }], "$[0].extra"],
    [[{ ...release, publisher: "not-a-publisher" }], "$[0].publisher"],
    [[{ ...release, artifactManifest: "short" }], "$[0].artifactManifest"],
    [[{ ...release, capabilities: [] }], "$[0].capabilities"],
    [[{ ...release, capabilities: { "bad name": capabilities["fabric.example"] } }], "$[0].capabilities.bad name"],
    [[{ ...release, capabilities: { "fabric.example": { expose: "example", contract: 2 } } }], "$[0].capabilities.fabric.example.expose"],
    [[{ ...release, capabilities: { "fabric.example": { expose: "./example", contract: 0 } } }], "$[0].capabilities.fabric.example.contract"],
    [[{ ...release, capabilities: { "fabric.example": { expose: "./example", contract: 2, extra: true } } }], "$[0].capabilities.fabric.example.extra"],
    [[release, { ...release, artifactManifest: digest }], "$[1].artifactManifest"],
  ] as const;

  for (const [value, path] of invalid) {
    const result = parsePublishedReleases(value);
    assert.equal(result.ok, false, JSON.stringify(value));
    if (!result.ok) assert.equal(result.error.path, path, JSON.stringify(result.error));
  }
});

test("parsePublishedReleases enforces release and capability entry limits", () => {
  const tooManyReleases = Array.from({ length: MAX_PUBLISHED_RELEASES + 1 }, (_, index) => ({
    ...release,
    artifactManifest: (index + 1).toString(16).padStart(64, "0"),
  }));
  let result = parsePublishedReleases(tooManyReleases);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.path, "$");

  const tooManyCapabilities = Object.fromEntries(
    Array.from({ length: MAX_PUBLISHED_CAPABILITIES_PER_RELEASE + 1 }, (_, index) => [
      `capability.${index}`,
      { expose: `./capability-${index}`, contract: 1 },
    ]),
  );
  result = parsePublishedReleases([{ ...release, capabilities: tooManyCapabilities }]);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.path, "$[0].capabilities");
});
