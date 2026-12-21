import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { errorMessage, field, isRecord } from "../src/wire.ts";

test("errorMessage keeps an Error message and stringifies other values", () => {
  assert.equal(errorMessage(new Error("boom")), "boom");
  assert.equal(errorMessage(new TypeError("bad type")), "bad type");
  assert.equal(errorMessage("plain"), "plain");
  assert.equal(errorMessage(42), "42");
  assert.equal(errorMessage(null), "null");
  assert.equal(field({ code: "ENOENT" }, "code"), "ENOENT");
  assert.equal(isRecord({}), true);
  assert.equal(isRecord(null), false);
});
