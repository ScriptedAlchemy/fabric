import assert from "node:assert/strict";
import test from "node:test";
import { PRESETS, TRUST_SCOPES } from "../src/index.ts";

test("preset decisions are inspectable data", () => {
  assert.deepEqual(Object.keys(PRESETS).sort(), ["fleet", "local", "portable", "workspace"]);
  assert.equal(PRESETS.local.backend, "native-vm-if-available-else-wasm");
  assert.equal(PRESETS.fleet.placement, "any-ready-provider");
  assert.equal(PRESETS.workspace.isolation, "process");
  assert.equal(PRESETS.portable.backend, "wasm");
});

test("trust scopes are separate grants", () => {
  assert.deepEqual(TRUST_SCOPES, ["code", "guest-jobs", "workspace-commands", "files"]);
});
