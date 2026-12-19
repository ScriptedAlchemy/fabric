import "./private-home.mjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { jobPayload, runNativeJob } from "@fabric/guest/native-job";
import { providerFixture } from "./provider-fixture.mjs";

const nativeBackend = { kind: "native-vm", cost: "native", hypervisor: "kvm", nativeLinuxImage: "b".repeat(64) };
const lower = { export: "checkout", at: "/workspace", mode: "ro" };

test("the native payload carries a workspace overlay only as true and never with workspace changes", () => {
  const payload = JSON.parse(jobPayload("npm", ["test"], { cwd: "/workspace", workspaceOverlay: true }));
  assert.equal(payload.workspaceOverlay, true);
  assert.ok(!Object.hasOwn(JSON.parse(jobPayload("npm", [])), "workspaceOverlay"));
  for (const options of [{ workspaceOverlay: false }, { workspaceOverlay: "true" }, { workspaceOverlay: true, workspaceChanges: [] },
    { workspaceOverlay: true, workspaceEdits: [{ path: "a", base64: "YQ==" }] }]) {
    assert.throws(() => jobPayload("npm", [], options), TypeError, JSON.stringify(options));
  }
});

test("a native overlay job without exactly one live read-only /workspace mount fails before probing or allocating a work disk", async t => {
  const directory = await mkdtemp(join(tmpdir(), "workspace-overlay-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const host = join(directory, "host"), workDir = join(directory, "disks");
  await mkdir(host);
  const options = { workDiskDir: workDir, workDiskMiB: 16, workspaceOverlay: true, imageDir: join(directory, "missing-image"),
    onEvent() { assert.fail("the rejected job emitted a VM event"); } };
  const fs = {};
  for (const mounts of [{}, { mounts: [{ host, guest: "/workspace" }] }, { mounts: [{ host, guest: "/src", readOnly: true }] },
    { exportMounts: [{ fs, guest: "/workspace" }] }, { exportMounts: [{ fs, guest: "/workspace", readOnly: true, immutable: true }] },
    { mounts: [{ host, guest: "/workspace", readOnly: true }], exportMounts: [{ fs, guest: "/out" }] }]) {
    await assert.rejects(runNativeJob("true", [], { ...options, ...mounts }),
      error => error instanceof TypeError && /workspace overlay/.test(error.message), JSON.stringify(mounts));
  }
  await assert.rejects(stat(workDir), { code: "ENOENT" });
});

test("a provider passes a workspace overlay to its native adapter and refuses an invalid one before admission", async t => {
  const started = [];
  const provider = await providerFixture(t, { guestBackends: [nativeBackend],
    startGuest(job) {
      started.push(job);
      return { exitCode: 0, backend: nativeBackend };
    } });
  const where = { kind: "provider", id: provider.key.id };
  const grant = id => ({ export: lower.export, job: id, mode: "ro", exporter: provider.key.id,
    url: "https://127.0.0.1:7700/", token: "grant", expiresAt: Date.now() + 60_000 });
  for (const invalid of [{ workspaceOverlay: false, mounts: [lower] }, { workspaceOverlay: true, mounts: [{ ...lower, mode: "rw" }] },
    { workspaceOverlay: true, backend: "wasm", mounts: [lower] }]) {
    const id = crypto.randomUUID();
    const refused = await provider.submit({ where, backend: "native-vm", ...invalid }, { id, mountGrants: [grant(id)] });
    assert.equal(refused.status, 400, JSON.stringify(invalid));
  }
  assert.deepEqual(started, []);
  const id = crypto.randomUUID();
  const admitted = await provider.submit({ where, backend: "native-vm", cwd: "/workspace", mounts: [lower], workspaceOverlay: true },
    { id, mountGrants: [grant(id)] });
  assert.equal(admitted.status, 200, admitted.refusal?.message);
  const outcome = (await admitted.stream).at(-1);
  assert.equal(outcome.status, "done", JSON.stringify(outcome));
  assert.equal(started.length, 1);
  assert.equal(started[0].workspaceOverlay, true);
  assert.equal(started[0].workspaceChanges, undefined);
  assert.deepEqual(started[0].mounts.map(({ at, mode }) => ({ at, mode })), [{ at: "/workspace", mode: "ro" }]);
});
