import assert from "node:assert/strict";
import test from "node:test";
import { openSharedFilesystem } from "@fabric/client/filesystem-client";
import { parseMountArgument } from "../packages/cli/src/mount-argument.ts";

const exporter = `SHA256:${"1".repeat(64)}`;
const provider = `SHA256:${"2".repeat(64)}`;
const job = "job-one";

test("a mount argument names an export, and a shared filesystem refuses a grant for another one", () => {
  const mount = parseMountArgument("fixtures:/work:ro");
  assert.deepEqual(parseMountArgument("fixtures:/work"), { export: "fixtures", at: "/work", mode: "rw" });
  assert.throws(() => parseMountArgument("fixtures:work"), /--mount/);
  const url = "https://127.0.0.1:6000/v1/files/fixtures/";
  const grant = { export: mount.export, mode: mount.mode, exporter, job, url, token: "token", expiresAt: Date.now() + 10000 };
  const access = { exporter, job, url, fetch() { assert.fail("no filesystem request should be sent"); } };
  for (const patch of [{ export: "wrong" }, { job: "other" }, { exporter: provider }, { mode: "rw" }, { url: "https://wrong.invalid" }]) {
    assert.throws(() => openSharedFilesystem({ ...grant, ...patch }, { ...access, ...mount }), { code: "EACCES" });
  }
  assert.throws(() => openSharedFilesystem({ ...grant, expiresAt: 0 }, { ...access, ...mount }), /expired/);
});

test("a shared filesystem honors read-only mode and expiry before sending a request", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const mount = parseMountArgument("fixtures:/work:ro");
  const url = "https://127.0.0.1:9/v1/files/fixtures/";
  const expiresAt = Date.now() + 1000;
  const grant = { export: mount.export, mode: "ro", exporter, job, url, token: "token", expiresAt };
  let calls = 0;
  const fetch = () => {
    calls += 1;
    throw new Error("down");
  };
  const fs = openSharedFilesystem(grant, { export: mount.export, exporter, job, url, mode: "ro", fetch });
  const flags = { read: true, write: true, append: false, truncate: false };
  await assert.rejects(fs.open("/source", flags), { code: "EROFS" });
  await assert.rejects(fs.create("/new", 0o644), { code: "EROFS" });
  await assert.rejects(fs.mkdir("/dir", 0o755), { code: "EROFS" });
  assert.equal(calls, 0);
  await assert.rejects(fs.getattr("/source"), { code: "ENOTCONN" });
  assert.equal(calls, 1);
  t.mock.timers.tick(1000);
  await assert.rejects(fs.getattr("/source"), { code: "EACCES" });
  await assert.rejects(fs.open("/source", { ...flags, write: false }), { code: "EACCES" });
  assert.equal(calls, 1);
});
