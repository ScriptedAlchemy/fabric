import assert from "node:assert/strict";
import test from "node:test";
import {
  assertPlacedFor,
  captureOutput,
  guestJob as makeGuestJob,
  MAX_CAPTURED_OUTPUT_UNITS,
  MAX_JSON_BYTES,
  parseCapabilityDescriptor,
  parseExportNameJson,
  parseJob,
  parseJobJson,
  parseJobOutcome,
  parseOffer,
  parseProviderCapabilities,
  placeJob,
  processJob as makeProcessJob,
  workspaceOwners,
} from "../src/index.ts";
import type { ParseResult, ProviderView } from "../src/index.ts";
import { capabilityDescriptor, doneOutcome, guestJob, offer, processJob, providerCapabilities } from "./fixtures.ts";

function parsed<T>(result: ParseResult<T>): T {
  assert.equal(result.ok, true, result.ok ? undefined : result.error.message);
  return result.value;
}

const capabilities = parsed(parseProviderCapabilities(providerCapabilities));
const ready: ProviderView = {
  state: "ready",
  capabilities,
  offer: parsed(parseOffer(offer)),
  seenVia: "lan",
};
const codeUntrusted: ProviderView = {
  state: "code-untrusted",
  capabilities,
  publisher: capabilities.release.publisher,
};
const incompatible: ProviderView = {
  state: "incompatible",
  capabilities,
  capability: "fabric.run",
  reason: { kind: "incompatible-contract", older: "ours", ours: [1], theirs: [2] },
};

test("every reachable workspace claimant counts and a sole owner must be ready", () => {
  const job = parsed(parseJob(processJob));
  assert.equal(placeJob(job, capabilities.id, workspaceOwners([ready])).ok, true);
  for (const view of [codeUntrusted, incompatible]) {
    const placed = placeJob(job, capabilities.id, workspaceOwners([view]));
    assert.equal(placed.ok, false);
    if (!placed.ok) assert.equal(placed.error.kind, "owner-unavailable");
  }
  const otherCapabilities = parsed(parseProviderCapabilities({
    ...providerCapabilities,
    id: `SHA256:${"d".repeat(64)}`,
  }));
  const otherCodeUntrusted: ProviderView = { ...codeUntrusted, capabilities: otherCapabilities };
  const ambiguous = placeJob(job, capabilities.id, workspaceOwners([ready, otherCodeUntrusted]));
  assert.deepEqual(ambiguous.ok, false);
  if (!ambiguous.ok) assert.equal(ambiguous.error.kind, "ambiguous-owner");
});

test("assertPlacedFor detects provider edits hidden by a brand-preserving spread", () => {
  const job = parsed(parseJob(guestJob));
  const placed = placeJob(job, capabilities.id);
  assert.equal(placed.ok, true);
  if (!placed.ok) return;
  assert.equal(assertPlacedFor(placed.value, capabilities.id).ok, true);
  const other = parsed(parseProviderCapabilities({ ...providerCapabilities, id: `SHA256:${"d".repeat(64)}` })).id;
  const retargeted = { ...placed.value, provider: other };
  const mismatch = Reflect.apply(assertPlacedFor, undefined, [retargeted, capabilities.id]);
  assert.equal(mismatch.ok, false);
  if (!mismatch.ok) {
    assert.equal(mismatch.error.kind, "provider-mismatch");
    if (mismatch.error.kind === "provider-mismatch") assert.equal(mismatch.error.pinned, other);
  }

  const guest = placeJob(job, capabilities.id);
  assert.equal(guest.ok && guest.value.isolation, "guest");
  if (guest.ok && guest.value.isolation === "guest") {
    const whereEdited = { ...guest.value, where: { kind: "provider", id: other } as const };
    assert.equal(Reflect.apply(assertPlacedFor, undefined, [whereEdited, capabilities.id]).ok, false);
  }
});

test("captureOutput enforces the parser cap and truncation flags", () => {
  assert.equal(MAX_CAPTURED_OUTPUT_UNITS, 1_048_576);
  const exact = captureOutput();
  exact.append("stdout", "x".repeat(MAX_CAPTURED_OUTPUT_UNITS));
  exact.append("stderr", new Uint8Array([0xcf]));
  exact.append("stderr", new Uint8Array([0x80]));
  const captured = exact.finish();
  assert.equal(captured.stdout.length, MAX_CAPTURED_OUTPUT_UNITS);
  assert.equal(captured.stderr, "π");
  assert.deepEqual(captured.truncated, { stdout: false, stderr: false });
  assert.equal(parseJobOutcome({ ...doneOutcome, ...captured }).ok, true);

  const overflow = captureOutput();
  overflow.append("stdout", "x".repeat(MAX_CAPTURED_OUTPUT_UNITS + 1));
  overflow.append("stderr", "extra");
  const truncated = overflow.finish();
  assert.equal(truncated.stdout.length, MAX_CAPTURED_OUTPUT_UNITS);
  assert.deepEqual(truncated.truncated, { stdout: true, stderr: false });
  assert.equal(parseJobOutcome({ ...doneOutcome, ...truncated }).ok, true);

  const prefix = "x".repeat(MAX_CAPTURED_OUTPUT_UNITS - 1);
  const split = captureOutput();
  split.append("stdout", `${prefix}🙂`);
  split.append("stdout", "later");
  const complete = split.finish();
  assert.equal(complete.stdout, prefix);
  assert.equal(complete.truncated.stdout, true);
  assert.equal(parseJobOutcome({ ...doneOutcome, ...complete }).ok, true);
});

test("job constructors convert Uint8Array input to base64 wire data", () => {
  const guest = parsed(parseJob(guestJob));
  const process = parsed(parseJob(processJob));
  if (guest.isolation !== "guest" || process.isolation !== "process") assert.fail("Unexpected fixture isolation.");
  for (const job of [
    parsed(makeGuestJob({ ...guest, input: new Uint8Array([0, 255]) })),
    parsed(makeProcessJob({ ...process, input: new Uint8Array([0, 255]) })),
  ]) {
    assert.deepEqual(job.input, { base64: "AP8=" });
    const result = parseJob(job);
    assert.deepEqual(result, { ok: true, value: job });
  }
});

test("descriptor field ordering does not admit a proxy as JSON data", () => {
  assert.equal(parseCapabilityDescriptor(new Proxy(capabilityDescriptor, {})).ok, false);
});

test("JSON entry points decode guarded JSON text", () => {
  assert.equal(parseJobJson(JSON.stringify(guestJob)).ok, true);
  assert.deepEqual(parseExportNameJson('"fixtures"'), { ok: true, value: "fixtures" });
  assert.equal(parseJobJson("{").ok, false);
  const oversized = parseExportNameJson("x".repeat(MAX_JSON_BYTES + 1));
  assert.equal(oversized.ok, false);
  if (!oversized.ok) assert.equal(oversized.error.code, "invalid-value");
});
