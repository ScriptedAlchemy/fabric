import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { peerOperation, decodePeerHeader, encodePeerHeader } from "../src/peer.ts";
import {
  parseProviderUpdateReply, parseProviderUpdateRequest, parseProviderUpdateState, previewVersion,
} from "../src/update.ts";

const id = "0f8fad5b-d9cb-469f-a165-70867728950e";
const sha = "a".repeat(40);
const provider = `SHA256:${"b".repeat(64)}`;
const bytes = (value: unknown) => new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));
const state = { schema: 1, id, commit: sha, requester: provider, phase: "draining", from: "0.0.0", to: previewVersion(sha),
  deadline: 10, at: 5, launcher: "/home/u/.local/bin/fabric", provider: 42, quietUntil: "2026-12-20T00:00:00.000Z" };

test("provider update requests carry one kind with exactly its fields", () => {
  assert.deepEqual(parseProviderUpdateRequest(bytes({ kind: "start", id, commit: sha, drainMs: 60_000 })),
    { ok: true, value: { kind: "start", id, commit: sha, drainMs: 60_000 } });
  assert.deepEqual(parseProviderUpdateRequest(bytes({ kind: "cancel", id })), { ok: true, value: { kind: "cancel", id } });
  for (const invalid of [
    { kind: "start", id, commit: sha.slice(1), drainMs: 1 },
    { kind: "start", id, commit: "A".repeat(40), drainMs: 1 },
    { kind: "start", id, commit: sha, drainMs: -1 },
    { kind: "start", id, commit: sha, drainMs: 8 * 24 * 3_600_000 },
    { kind: "start", id, commit: sha },
    { kind: "status", id, commit: sha },
    { kind: "status", id: id.toUpperCase() },
    { kind: "restart", id },
  ]) assert.equal(parseProviderUpdateRequest(bytes(invalid)).ok, false, JSON.stringify(invalid));
  assert.equal(parseProviderUpdateRequest(bytes(`{"kind":"status","id":"${id}","id":"${id}"}`)).ok, false);
  assert.equal(parseProviderUpdateRequest(new Uint8Array([0xff])).ok, false);
});

test("provider update states and replies are parsed, not cast", () => {
  assert.deepEqual(parseProviderUpdateState(bytes(state)), { ok: true, value: state });
  assert.deepEqual(parseProviderUpdateReply(bytes({ state })),
    { ok: true, value: { state } });
  assert.deepEqual(parseProviderUpdateReply(bytes({ refused: "no" })), { ok: true, value: { refused: "no" } });
  for (const invalid of [{ ...state, phase: "paused" }, { ...state, schema: 2 }, { ...state, extra: 1 }, { ...state, provider: -1 },
    { ...state, requester: "alpha" }]) {
    assert.equal(parseProviderUpdateState(bytes(invalid)).ok, false, JSON.stringify(invalid));
  }
  assert.equal(parseProviderUpdateReply(bytes({ refused: "no", state })).ok, false);
});

test("the update operation is a peer frame operation", () => {
  const header = { sequence: 1n, request: 1n, offset: 0n, serviceNs: 0n, readNs: 0n, verifyNs: 0n, stream: 1, handle: 0,
    length: 0, requested: 0, error: 0, operation: peerOperation.update, direction: 0 as const, tag: new Uint8Array(16) };
  assert.equal(decodePeerHeader(encodePeerHeader(header)).operation, 28);
  assert.throws(() => encodePeerHeader({ ...header, operation: 29 as never }), RangeError);
});
