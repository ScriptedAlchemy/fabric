import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { parseArtifactManifest, parseArtifactManifestJson, parseCapabilityDescriptor, parsePublishedReleases } from "../src/index.ts";
import { artifactManifest } from "./fixtures.ts";

test("an application release needs no guest kernel", () => {
  const result = parseArtifactManifest({ ...artifactManifest, kernels: [] });
  assert.equal(result.ok, true);
  if (result.ok) assert.deepEqual(result.value.kernels, []);
});

test("kernel-free releases preserve validation of every declared kernel digest", () => {
  for (const kernels of [["invalid"], ["a".repeat(64), "a".repeat(64)], null]) {
    assert.equal(parseArtifactManifest({ ...artifactManifest, kernels }).ok, false);
  }
  const { kernels: _kernels, ...missing } = artifactManifest;
  assert.equal(parseArtifactManifest(missing).ok, false);
});

const descriptor = {
  id: "demo.counter", contract: 1,
  verbs: [{
    name: "watch", description: "Watch the count", stream: true,
    input: { type: "object", properties: { from: { type: "integer" } }, required: ["from"] },
    output: { type: "integer" },
  }],
};
const service = { expose: "./counter", contract: 1, descriptor };

function withService(entry: unknown) {
  const capabilities = { [descriptor.id]: entry };
  return [
    parseArtifactManifestJson(JSON.stringify({ ...artifactManifest, capabilities })),
    parsePublishedReleases([{ publisher: artifactManifest.publisher, artifactManifest: "d".repeat(64), capabilities }]),
  ] as const;
}

test("a streaming service descriptor survives the manifest and published release round trip", () => {
  const [manifest, published] = withService(service);
  assert.ok(manifest.ok && published.ok);
  for (const capabilities of [manifest.value.capabilities, published.value[0]!.capabilities]) {
    assert.deepEqual(structuredClone(capabilities[descriptor.id]), service);
  }
});

test("release formats reject inconsistent or malformed service descriptors at their nested paths", () => {
  for (const [entry, suffix] of [
    [{ ...service, task: {} }, ""],
    [{ ...service, descriptor: { ...descriptor, id: "demo.other" } }, ".id"],
    [{ ...service, descriptor: { ...descriptor, contract: 2 } }, ".contract"],
    [{ ...service, descriptor: { ...descriptor, verbs: [{ ...descriptor.verbs[0], output: { type: "array" } }] } }, ".verbs[0].output.items"],
  ] as const) {
    const [manifest, published] = withService(entry);
    assert.ok(!manifest.ok && !published.ok);
    assert.equal(manifest.error.path, "$.capabilities.demo.counter.descriptor" + suffix);
    assert.equal(published.error.path, "$[0].capabilities.demo.counter.descriptor" + suffix);
  }
});

test("a streaming verb must declare literal true at the descriptor boundary", () => {
  for (const stream of [false, null, "true", 1]) {
    const candidate = { ...descriptor, verbs: [{ ...descriptor.verbs[0], stream }] };
    const result = parseCapabilityDescriptor(candidate);
    assert.ok(!result.ok);
    assert.equal(result.error.path, "$.verbs[0].stream");
    const [manifest, published] = withService({ ...service, descriptor: candidate });
    assert.ok(!manifest.ok && !published.ok);
    assert.equal(manifest.error.path, "$.capabilities.demo.counter.descriptor.verbs[0].stream");
    assert.equal(published.error.path, "$[0].capabilities.demo.counter.descriptor.verbs[0].stream");
  }
});
