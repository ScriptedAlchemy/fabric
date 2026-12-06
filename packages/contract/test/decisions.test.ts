import assert from "node:assert/strict";
import test from "node:test";
import {
  parseArtifactManifest,
  parseCapabilityDescriptor,
  parseJob,
  parseOffer,
  parseProviderCapabilities,
  parseProviderId,
  placeJob,
  releaseNameFor,
  validateAgainstSchema,
  workspaceOwners,
} from "../src/index.ts";
import type { ProviderId, ReadyProviderView } from "../src/index.ts";
import { artifactManifest, capabilityDescriptor, guestJob, offer, processJob, providerCapabilities } from "./fixtures.ts";

function provider(id: string, workspaces: string[]): ReadyProviderView {
  const parsedId = parseProviderId(id);
  assert.equal(parsedId.ok, true);
  if (!parsedId.ok) throw new Error("Expected a provider id.");
  const capabilities = parseProviderCapabilities({ ...providerCapabilities, id, workspaces });
  assert.equal(capabilities.ok, true);
  if (!capabilities.ok) throw new Error("Expected provider capabilities.");
  const parsedOffer = parseOffer({ ...offer, provider: id });
  assert.equal(parsedOffer.ok, true);
  if (!parsedOffer.ok) throw new Error("Expected an offer.");
  return { state: "ready", capabilities: capabilities.value, offer: parsedOffer.value, seenVia: "lan" };
}

const alphaText = `SHA256:${"1".repeat(64)}`;
const betaText = `SHA256:${"2".repeat(64)}`;
const parsedAlpha = parseProviderId(alphaText);
assert.equal(parsedAlpha.ok, true);
if (!parsedAlpha.ok) throw new Error("Expected alpha id.");
const alpha: ProviderId = parsedAlpha.value;

test("decision a: placeJob resolves one provider and refuses conflicting placement", () => {
  const parsed = parseJob(guestJob);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  const placed = placeJob(parsed.value, alpha);
  assert.equal(placed.ok, true);
  if (!placed.ok) return;
  assert.equal(placed.value.isolation, "guest");
  if (placed.value.isolation !== "guest") return;
  assert.deepEqual(placed.value.where, { kind: "provider", id: alpha });

  const pinned = placeJob(placed.ok ? placed.value : parsed.value, alpha);
  assert.equal(pinned.ok, true);
  const parsedBeta = parseProviderId(betaText);
  assert.equal(parsedBeta.ok, true);
  if (parsedBeta.ok) {
    const mismatch = placeJob(pinned.ok ? pinned.value : parsed.value, parsedBeta.value);
    assert.equal(mismatch.ok, false);
    if (!mismatch.ok) assert.equal(mismatch.error.kind, "provider-mismatch");
  }

  const process = parseJob(processJob);
  assert.equal(process.ok, true);
  if (process.ok) {
    assert.equal(placeJob(process.value, alpha).ok, false);
    const owners = workspaceOwners([provider(alphaText, ["rspack"])]);
    assert.equal(placeJob(process.value, alpha, owners).ok, true);
  }
});

test("decision b: workspaceOwners reports only the workspaces with conflicts", () => {
  const alphaView = provider(alphaText, ["shared", "alpha-only"]);
  const betaView = provider(betaText, ["shared", "beta-only"]);
  const owners = workspaceOwners([alphaView, betaView, alphaView]);
  assert.deepEqual(owners.get("alpha-only"), { ok: true, owner: alphaView.capabilities.id });
  assert.deepEqual(owners.get("beta-only"), { ok: true, owner: betaView.capabilities.id });
  assert.deepEqual(owners.get("shared"), {
    ok: false,
    error: { kind: "ambiguous-owner", workspace: "shared", providers: [alphaView.capabilities.id, betaView.capabilities.id] },
  });
  assert.equal(owners.has("unclaimed"), false);
});

test("decision c: artifact manifests are closed, verified release descriptions", () => {
  const parsed = parseArtifactManifest(artifactManifest);
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(Object.getPrototypeOf(parsed.value.capabilities), null);
    assert.equal(releaseNameFor(parsed.value.files[0]!.sha256), `fabric_${"a".repeat(64)}`);
    assert.deepEqual(parseArtifactManifest(parsed.value), parsed);
  }
  assert.equal(parseArtifactManifest({ ...artifactManifest, extra: true }).ok, false);
  assert.equal(parseArtifactManifest({ ...artifactManifest, files: [{ ...artifactManifest.files[0]!, path: "/absolute" }] }).ok, false);
  assert.equal(parseArtifactManifest({ ...artifactManifest, files: [{ ...artifactManifest.files[0]!, path: "../escape" }] }).ok, false);
  assert.equal(parseArtifactManifest({ ...artifactManifest, files: [artifactManifest.files[0]!, artifactManifest.files[0]!] }).ok, false);
});

test("decision 6: validateAgainstSchema checks generic invoke input", () => {
  const descriptor = parseCapabilityDescriptor(capabilityDescriptor);
  assert.equal(descriptor.ok, true);
  if (!descriptor.ok) return;
  const schema = descriptor.value.verbs[0]!.input;
  assert.equal(validateAgainstSchema(schema, { name: "snapshot" }).ok, true);
  for (const [value, path] of [
    [{}, "$.name"],
    [{ name: 4 }, "$.name"],
    [{ name: "snapshot", extra: true }, "$.extra"],
    [null, "$"],
  ] as const) {
    const result = validateAgainstSchema(schema, value);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error.path, path);
  }
  assert.equal(validateAgainstSchema({ type: "array", items: { type: "integer" } }, [1, 2, 3]).ok, true);
  assert.equal(validateAgainstSchema({ type: "string", nullable: true }, null).ok, true);
});

test("published ownership entries cannot redirect placement", () => {
  const ready = provider(alphaText, ["rspack"]);
  const other = provider(betaText, ["rspack"]);
  const owners = workspaceOwners([ready]);
  const beta = other.capabilities.id;
  const entry = owners.get("rspack");
  assert.ok(entry?.ok);
  assert.equal(Reflect.set(entry, "owner", beta), false);
  for (const [, value] of owners) assert.equal(Reflect.set(value, "owner", beta), false);
  owners.forEach(value => assert.equal(Reflect.set(value, "owner", beta), false));
  const job = parseJob(processJob);
  assert.ok(job.ok);
  assert.equal(placeJob(job.value, beta, owners).ok, false);
  assert.equal(placeJob(job.value, alpha, owners).ok, true);

  const refreshed = workspaceOwners([ready, {
    state: "unreachable", id: beta, name: "provider-b", lastSeen: 0, why: "offline", workspaces: other.capabilities.workspaces,
  }]);
  const conflict = refreshed.get("rspack");
  assert.ok(conflict?.ok === false && conflict.error.kind === "ambiguous-owner");
  assert.equal(Reflect.set(conflict.error.providers, "1", alpha), false);
  assert.deepEqual(conflict.error.providers, [alpha, beta]);
  assert.equal(placeJob(job.value, alpha, refreshed).ok, false);
});
