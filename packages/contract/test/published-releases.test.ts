import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { MAX_PUBLISHED_CAPABILITIES_PER_RELEASE, MAX_PUBLISHED_RELEASES } from "../src/capabilities.ts";
import { parseArtifactManifest, parseArtifactTask, parseProviderCapabilities, parsePublishedReleases } from "../src/index.ts";
import { artifactManifest, providerCapabilities, publisherId } from "./fixtures.ts";

const digest = "d".repeat(64);
const capabilities = {
  "fabric.example": { expose: "./example", contract: 2 },
  "acme.tools": { expose: "./tools/index", contract: 7 },
};

const release = {
  publisher: publisherId,
  artifactManifest: digest,
  capabilities,
};

test("task requirements survive sealing and advertisement independently of the source", () => {
  const task = {
    description: "Run tests in the project", requires: ["arm", "host=linux"], cpus: 2, memoryMiB: 1024,
    image: "localhost:5000/node:24", files: "project", execution: "span",
  };
  const expected = structuredClone(task);
  const entries = { ...capabilities, test: { expose: "./test", contract: 1, task } };
  const descriptor = parseArtifactTask(task);
  const manifest = parseArtifactManifest({ ...artifactManifest, capabilities: entries });
  const provider = parseProviderCapabilities({ ...providerCapabilities, publishedReleases: [{ ...release, capabilities: entries }] });
  assert.ok(descriptor.ok && manifest.ok && provider.ok);
  task.requires[0] = "x64";
  task.cpus = 8;
  assert.deepEqual({ ...descriptor.value }, expected);
  assert.deepEqual({ ...manifest.value.capabilities.test?.task }, expected);
  const advertised = provider.value.publishedReleases![0]!.capabilities;
  assert.deepEqual({ ...advertised.test?.task }, expected);
  assert.equal(Object.hasOwn(advertised["acme.tools"]!, "task"), false);
  for (const valid of [{}, { inputs: { dataset: "string", count: "integer", clean: "boolean" } }, { execution: "guest" }, { execution: "workspace", requires: ["cuda"] }, { memoryMiB: 64 }]) {
    assert.equal(parseArtifactTask(valid).ok, true);
  }
});

test("invalid task fields are rejected at their own path in both release formats", () => {
  const invalid: readonly [unknown, string][] = [
    [{ inputs: {} }, ".inputs"], [{ inputs: { foo: "path" } }, ".inputs.foo"],
    [{ inputs: { constructor: "string" } }, ".inputs.constructor"], [{ inputs: { "-x": "integer" } }, ".inputs.-x"],
    [null, ""], [{ description: " " }, ".description"], [{ description: "x".repeat(513) }, ".description"],
    [{ description: "\x1b[31m" }, ".description"], [{ requires: [] }, ".requires"],
    [{ requires: Array(17).fill("arm") }, ".requires"], [{ requires: ["host="] }, ".requires[0]"],
    [{ requires: ["arm", "a".repeat(65)] }, ".requires[1]"], [{ requires: ["--image"] }, ".requires[0]"],
    [{ requires: ["arm,linux"] }, ".requires[0]"], [{ requires: ["arm", null] }, ".requires[1]"],
    [{ cpus: 0 }, ".cpus"], [{ memoryMiB: 63 }, ".memoryMiB"], [{ cpus: 1.5 }, ".cpus"],
    [{ memoryMiB: Number.MAX_SAFE_INTEGER + 1 }, ".memoryMiB"], [{ image: "bad name" }, ".image"],
    [{ image: "--privileged" }, ".image"], [{ execution: "local" }, ".execution"], [{ files: "/tmp" }, ".files"],
    [{ network: "direct" }, ".network"], [{ command: "sh" }, ".command"], [{ env: {} }, ".env"],
  ];
  for (const [task, suffix] of invalid) {
    const entries = { test: { expose: "./test", contract: 1, task } };
    for (const [result, path] of [
      [parseArtifactTask(task), "$"],
      [parseArtifactManifest({ ...artifactManifest, capabilities: entries }), "$.capabilities.test.task"],
      [parsePublishedReleases([{ ...release, capabilities: entries }]), "$[0].capabilities.test.task"],
    ] as const) {
      assert.equal(result.ok, false, JSON.stringify(task));
      if (!result.ok) assert.equal(result.error.path, path + suffix);
    }
  }
});

test("task metadata counts toward the published release byte limit", () => {
  const advertise = (description: string) => parsePublishedReleases([{ ...release, capabilities: Object.fromEntries(
    Array.from({ length: 22 }, (_, i) => [`job${i}`, { expose: "./test", contract: 1, task: { description } }]),
  ) }]);
  assert.equal(advertise("a".repeat(512)).ok, true);
  const tooLarge = advertise("界".repeat(512));
  assert.equal(tooLarge.ok, false);
  if (!tooLarge.ok) assert.equal(tooLarge.error.path, "$");
});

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
