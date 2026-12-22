import "./private-home.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("the guest agent passes its Go tests on the host", t => {
  // CI reuses a cached guest image when only these tests change, so the image build alone would never run them.
  if (process.platform !== "linux") return t.skip("needs Linux");
  const cwd = fileURLToPath(new URL("../native/vm-image/agent/", import.meta.url));
  const result = spawnSync(process.env.GO ?? "go", ["test", "-mod=readonly", "-vet=all", "."], {
    cwd, encoding: "utf8", env: { ...process.env, GOWORK: "off", GOFLAGS: "" },
  });
  if (result.error?.code === "ENOENT") return t.skip("needs Go for the guest agent");
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
