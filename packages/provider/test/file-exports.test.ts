import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, link, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseProviderId } from "@fabric/contract";
import { createFileExports } from "../src/file-exports.ts";
import { openExportSnapshots } from "../src/export-snapshot.ts";

async function exportsFixture(t: test.TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "fabric-exports-")));
  const home = join(root, "home");
  const directory = join(root, "source");
  await Promise.all([mkdir(home, { mode: 0o700 }), mkdir(directory)]);
  const exporter = parseProviderId(`SHA256:${"1".repeat(64)}`);
  assert.ok(exporter.ok);
  const open = () => createFileExports({
    exporter: exporter.value,
    home,
    origin: () => "https://127.0.0.1:7700",
    liveMembers: async () => new Set([exporter.value]),
  });
  const files = await open();
  t.after(async () => {
    await files.close();
    await rm(root, { recursive: true, force: true });
  });
  return { files, open, home, publication: { name: "fixtures", directory, mode: "ro", allow: "enrolled", ttlMs: 60_000 } };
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
  const { files, home, publication } = await exportsFixture(t);
  const original = join(publication.directory, "source");
  const directory = join(original, "bin");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "tool"), "version one", { mode: 0o755 });
  await link(join(directory, "tool"), join(directory, "alias"));
  await symlink("bin/tool", join(original, "tool"));
  t.after(() => chmod(directory, 0o755).catch(() => {}));
  await chmod(directory, 0o555);
  const mtime = 1_650_000_000;
  await utimes(join(directory, "tool"), mtime, mtime);
  await utimes(directory, mtime, mtime);

  const snapshots = await openExportSnapshots(home);
  const snapshot = await snapshots.copy(original);
  t.after(snapshot.close);
  const saved = join(snapshot.directory, "bin", "tool");
  await writeFile(join(directory, "tool"), "version two");
  const attributes = await stat(saved);
  assert.equal(attributes.mode & 0o777, 0o755);
  assert.equal(attributes.atimeMs, mtime * 1000);
  assert.equal(attributes.mtimeMs, mtime * 1000);
  assert.equal(await readFile(saved, "utf8"), "version one");
  assert.equal(attributes.ino, (await stat(join(snapshot.directory, "bin", "alias"))).ino);
  assert.notEqual(attributes.ino, (await stat(join(directory, "tool"))).ino);
  assert.equal(await readlink(join(snapshot.directory, "tool")), "bin/tool");
  assert.equal((await stat(join(snapshot.directory, "bin"))).mode & 0o777, 0o555);
  assert.equal((await stat(join(snapshot.directory, "bin"))).mtimeMs, mtime * 1000);
  await snapshot.close();
  await assert.rejects(stat(snapshot.directory), { code: "ENOENT" });
  await chmod(directory, 0o755);

  const request = { ...publication, directory: original, snapshot: true };
  await assert.rejects(files.publish({ ...request, mode: "rw" }), /read-only/);
  await assert.rejects(files.publish({ ...publication, directory: home, mode: "rw" }), { status: 409 });
  await assert.rejects(files.publish({ ...request, directory: snapshots.path }), { status: 409 });
  assert.ok((await files.publish(request)).snapshot);
  assert.equal(files.unpublish(publication.name), true);
  await files.close();
  assert.deepEqual(await readdir(snapshots.path), []);
});

const publisher = `
  import assert from "node:assert/strict";
  import fs from "node:fs/promises";
  import { syncBuiltinESMExports } from "node:module";
  import { createFileExports } from ${JSON.stringify(new URL("../src/file-exports.ts", import.meta.url).href)};
  const [home, source, phase] = process.argv.slice(1);
  const cancel = new AbortController();
  const release = Promise.withResolvers();
  process.on("message", () => {
    cancel.abort(new Error("publication cancelled"));
    release.resolve();
  });
  if (phase !== "published") {
    const copy = fs.copyFile;
    fs.copyFile = async (...args) => {
      await copy(...args);
      process.send({ phase: "copying", path: args[1] });
      await release.promise;
    };
    syncBuiltinESMExports();
  }
  const exporter = "SHA256:" + "1".repeat(64);
  const files = await createFileExports({
    exporter, home, origin: () => "https://127.0.0.1:7700",
    liveMembers: async () => new Set([exporter]),
    signal: cancel.signal,
  });
  const publishing = files.publish({ name: "inputs", directory: source, mode: "ro", allow: "enrolled", ttlMs: 60000, snapshot: true });
  if (phase === "published") {
    assert.ok((await publishing).snapshot);
    process.send({ phase });
    await release.promise;
  } else {
    await assert.rejects(publishing, /publication cancelled/);
    assert.deepEqual(files.list(), []);
  }
  await files.close();
  process.disconnect();
`;

function startPublisher(t: test.TestContext, home: string, source: string, phase: "copying" | "published") {
  const child = spawn(process.execPath, ["--input-type=module", "-e", publisher, home, source, phase],
    { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const exited = once(child, "exit");
  t.after(async () => {
    child.kill("SIGKILL");
    await exited;
  });
  const ready = Promise.race([
    once(child, "message").then(([message]) => message),
    exited.then(status => assert.fail(`Publisher exited before ${phase}: ${status}`)),
  ]);
  return { child, ready, exited };
}

test("startup reclaims killed publishers' partial and published snapshots without touching a live owner or an unknown directory", async t => {
  const { home, open, publication } = await exportsFixture(t);
  const locked = join(publication.directory, "locked");
  await mkdir(locked);
  await writeFile(join(locked, "input"), "original");
  await chmod(locked, 0o555);
  const store = join(home, "export-snapshots");
  const entries = () => readdir(store);
  try {
    const live = startPublisher(t, home, publication.directory, "published");
    assert.deepEqual(await live.ready, { phase: "published" });
    const [liveId] = await entries();
    assert.ok(liveId);
    const published = startPublisher(t, home, publication.directory, "published");
    assert.deepEqual(await published.ready, { phase: "published" });
    const publishedId = (await entries()).find(id => id !== liveId);
    assert.ok(publishedId);
    const copying = startPublisher(t, home, publication.directory, "copying");
    const copy = await copying.ready;
    assert.equal(copy.phase, "copying");
    assert.equal(await readFile(copy.path, "utf8"), "original");
    assert.equal((await stat(join(store, publishedId, "tree", "locked"))).mode & 0o777, 0o555);

    const unknown = randomUUID();
    await mkdir(join(store, unknown));
    await writeFile(join(store, unknown, "input"), "not a snapshot");
    const lookalike = randomUUID();
    await symlink(publication.directory, join(store, lookalike));
    const before = (await entries()).sort();
    await (await open()).close();
    assert.deepEqual((await entries()).sort(), before);
    for (const dead of [published, copying]) {
      dead.child.kill("SIGKILL");
      assert.deepEqual(await dead.exited, [null, "SIGKILL"]);
    }
    assert.deepEqual((await entries()).sort(), before);
    await Promise.all([open(), open()].map(async opened => (await opened).close()));
    assert.deepEqual((await entries()).sort(), [liveId, lookalike, unknown].sort());
    const survivor = join(store, liveId, "tree", "locked");
    assert.equal(await readFile(join(survivor, "input"), "utf8"), "original");
    assert.equal((await stat(survivor)).mode & 0o777, 0o555);
    assert.equal(await readFile(join(store, unknown, "input"), "utf8"), "not a snapshot");
    assert.equal(await readFile(join(locked, "input"), "utf8"), "original");
    assert.equal((await stat(locked)).mode & 0o777, 0o555);

    live.child.send("close");
    assert.deepEqual(await live.exited, [0, null]);
    assert.deepEqual((await entries()).sort(), [lookalike, unknown].sort());
  } finally {
    await chmod(locked, 0o755);
  }
});

test("cancelling publication after a partial copy removes its tree without startup recovery", async t => {
  const { home, publication } = await exportsFixture(t);
  await writeFile(join(publication.directory, "input"), "source");
  const copying = startPublisher(t, home, publication.directory, "copying");
  const copy = await copying.ready;
  assert.equal(copy.phase, "copying");
  assert.equal(await readFile(copy.path, "utf8"), "source");
  copying.child.send("cancel");
  assert.deepEqual(await copying.exited, [0, null]);
  assert.deepEqual(await readdir(join(home, "export-snapshots")), []);
  assert.equal(await readFile(join(publication.directory, "input"), "utf8"), "source");
});
