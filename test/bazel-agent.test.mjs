import "./private-home.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("Bazel executes through Fabric and validates cached outputs", t => {
  const cwd = fileURLToPath(new URL("../native/bazel/", import.meta.url));
  const result = spawnSync(process.env.GO ?? "go", ["test", "-mod=readonly", "./..."], {
    cwd, encoding: "utf8", env: { ...process.env, GOWORK: "off", GOFLAGS: "" },
  });
  if (result.error?.code === "ENOENT") return t.skip("needs Go for the Bazel helper");
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
