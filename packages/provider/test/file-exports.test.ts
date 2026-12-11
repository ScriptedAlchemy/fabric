import assert from "node:assert/strict";
import { chmod, link, mkdir, mkdtemp, readFile, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseProviderId } from "@fabric/contract";
import { createFileExports } from "../src/file-exports.ts";
import { copyExportSnapshot } from "../src/export-snapshot.ts";

async function exportsFixture(t: test.TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "fabric-exports-"));
  const exporter = parseProviderId(`SHA256:${"1".repeat(64)}`);
  assert.ok(exporter.ok);
  const files = createFileExports({
    exporter: exporter.value,
    origin: () => "https://127.0.0.1:7700",
    liveMembers: async () => new Set([exporter.value]),
  });
  t.after(async () => {
    await files.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { files, publication: { name: "fixtures", directory, mode: "ro", allow: "enrolled", ttlMs: 60_000 } };
}

test("concurrent publications reserve an export name until initialization finishes", async t => {
  const { files, publication } = await exportsFixture(t);
  const results = await Promise.allSettled([files.publish(publication), files.publish(publication)]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  const refused = results.find(result => result.status === "rejected");
  assert.equal(refused?.reason.status, 409);
  assert.equal(files.list().length, 1);
  assert.equal(files.unpublish(publication.name), true);
  assert.equal((await files.publish(publication)).name, publication.name);
});

test("a failed publication releases its name for a later attempt", async t => {
  const { files, publication } = await exportsFixture(t);
  await assert.rejects(files.publish({ ...publication, directory: join(publication.directory, "missing") }), { code: "ENOENT" });
  assert.equal((await files.publish(publication)).name, publication.name);
});

test("closing exports waits for initialization and prevents an export from reappearing", async t => {
  const { files, publication } = await exportsFixture(t);
  const pending = files.publish(publication);
  await Promise.resolve();
  const results = await Promise.allSettled([pending, files.close()]);
  assert.equal(results[1]?.status, "fulfilled");
  assert.deepEqual(files.list(), []);
  await assert.rejects(files.publish(publication), { status: 503 });
  await files.close();
});

test("a snapshot has independent bytes, keeps links and modes, and releases its private tree", async t => {
  const { files, publication } = await exportsFixture(t);
  const original = join(publication.directory, "source");
  const directory = join(original, "bin");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "tool"), "version one", { mode: 0o755 });
  await link(join(directory, "tool"), join(directory, "alias"));
  await symlink("bin/tool", join(original, "tool"));
  await chmod(directory, 0o555);

  const snapshot = await copyExportSnapshot(original, () => () => {});
  t.after(snapshot.close);
  const saved = join(snapshot.directory, "bin", "tool");
  await writeFile(join(directory, "tool"), "version two");
  assert.equal(await readFile(saved, "utf8"), "version one");
  const attributes = await stat(saved);
  assert.equal(attributes.mode & 0o777, 0o755);
  assert.equal(attributes.ino, (await stat(join(snapshot.directory, "bin", "alias"))).ino);
  assert.notEqual(attributes.ino, (await stat(join(directory, "tool"))).ino);
  assert.equal(await readlink(join(snapshot.directory, "tool")), "bin/tool");
  assert.equal((await stat(join(snapshot.directory, "bin"))).mode & 0o777, 0o555);
  await snapshot.close();
  await assert.rejects(stat(snapshot.directory), { code: "ENOENT" });
  await chmod(directory, 0o755);

  const request = { ...publication, directory: original, snapshot: true };
  await assert.rejects(files.publish({ ...request, mode: "rw" }), /read-only/);
  await files.publish({ ...publication, name: "tmp", directory: tmpdir(), mode: "rw" });
  await assert.rejects(files.publish(request), { status: 409 });
  files.unpublish("tmp");
  // Retirement keeps the directory reserved until its filesystem has closed.
  await files.close();
});
