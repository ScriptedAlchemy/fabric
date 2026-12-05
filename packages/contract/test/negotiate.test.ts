import assert from "node:assert/strict";
import test from "node:test";
import { negotiateContract } from "../src/index.ts";

test("negotiation selects the highest common contract", () => {
  assert.deepEqual(negotiateContract([1, 2, 4], [2, 3, 4]), { ok: true, version: 4 });
});

test("negotiation identifies an older consumer", () => {
  const result = negotiateContract([2, 3], [4]);
  assert.deepEqual(result, {
    ok: false,
    error: { kind: "incompatible-contract", older: "ours", ours: [2, 3], theirs: [4] },
  });
});

test("negotiation identifies an older provider", () => {
  const result = negotiateContract([2, 4], [1, 3]);
  assert.equal(result.ok, false);
  if (!result.ok && result.error.kind === "incompatible-contract") assert.equal(result.error.older, "theirs");
});

test("empty version lists have no identifiable older side", () => {
  const result = negotiateContract([], [1]);
  assert.equal(result.ok, false);
  if (!result.ok && result.error.kind === "incompatible-contract") assert.equal(result.error.older, "unknown");
});

test("negotiation preserves both offered lists", () => {
  const ours = [1, 3];
  const theirs = [2, 4];
  const result = negotiateContract(ours, theirs);
  assert.equal(result.ok, false);
  if (!result.ok && result.error.kind === "incompatible-contract") {
    assert.deepEqual(result.error.ours, ours);
    assert.deepEqual(result.error.theirs, theirs);
  }
});
