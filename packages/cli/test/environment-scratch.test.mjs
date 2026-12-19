import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { decodeJsonText } from "@fabric/contract";
import { interruptedSession, stopSession } from "../src/environment-session.ts";
import { createEntry, entryPath, requireLock } from "../src/environment-store.ts";
import { openFleetSpan } from "../src/span.ts";
import { cleanSpanScratch, releaseSpanScratch } from "../src/span-scratch.ts";
import { unixSocketUnavailable } from "./support/unix-socket.ts";

const fixture = async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "fes-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = entryPath(home, "work");
  const record = await createEntry(path, "environment", {}, t.signal);
  const owner = join(path, "owner");
  const staging = join(home, "staging", "span");
  const directory = join(staging, "span-" + record.id.replaceAll("-", "") + "-" + "a".repeat(16));
  await mkdir(join(directory, "shared"), { recursive: true, mode: 0o700 });
  const { dev, ino, birthtimeNs } = await lstat(directory, { bigint: true });
  const data = { id: record.id, scratch: { directory, identity: `${dev}:${ino}:${birthtimeNs}` } };
  const save = (value = data) => writeFile(owner, JSON.stringify(value), { mode: 0o600 });
  await save();
  return { home, path, record, owner, data, save, staging, directory,
    workspaceExport: "/exports/env-" + record.id, scratchExport: "/exports/span-tmp-" + basename(directory).slice(5) };
};

test("stop retries an interrupted Span withdrawal and deletes only the recorded scratch", { skip: unixSocketUnavailable }, async t => {
  const f = await fixture(t);
  const foreign = join(f.staging, "span-" + "b".repeat(32));
  await mkdir(foreign);
  const sentinel = join(foreign, "keep");
  await writeFile(sentinel, "untouched");
  await symlink(foreign, join(f.directory, "shared", "outside"));
  const calls = [];
  let scratchStatus = 503;
  await using provider = createServer(async (req, res) => {
    calls.push([req.method, req.url]);
    // Observe the local directory before replying, even on the retry.
    const status = req.url === f.scratchExport && !(await lstat(f.directory).catch(() => undefined)) ? 500
      : req.url === f.scratchExport ? scratchStatus : 404;
    res.writeHead(status).end(JSON.stringify({ removed: status === 200 }));
  });
  provider.listen(join(f.home, "control.sock"));
  await once(provider, "listening");
  {
    using lease = requireLock(join(f.path, "runtime.sqlite"), "fixture lease");
    await assert.rejects(stopSession(f.home, f.path, f.record, t.signal), /still active/);
  }
  assert.deepEqual(calls, []);
  await assert.rejects(stopSession(f.home, f.path, f.record, t.signal), /retry fabric env stop work/);
  assert.equal(await interruptedSession(f.path, f.record), true);
  assert.ok((await lstat(f.directory)).isDirectory());
  scratchStatus = 200;
  await stopSession(f.home, f.path, f.record, t.signal);
  await stopSession(f.home, f.path, f.record, t.signal);
  assert.equal(await interruptedSession(f.path, f.record), false);
  await assert.rejects(lstat(f.directory), { code: "ENOENT" });
  assert.equal(await readFile(sentinel, "utf8"), "untouched");
  assert.deepEqual(calls, [f.workspaceExport, f.scratchExport, f.workspaceExport, f.scratchExport].map(path => ["DELETE", path]));
});

test("recovery refuses foreign owner and scratch identities, replaced paths and links", { skip: unixSocketUnavailable }, async t => {
  const f = await fixture(t);
  const calls = [];
  let replace;
  await using provider = createServer(async (req, res) => {
    calls.push(req.url);
    if (req.url === f.scratchExport) await replace?.();
    res.writeHead(404).end(JSON.stringify({ removed: false }));
  });
  provider.listen(join(f.home, "control.sock"));
  await once(provider, "listening");
  const stop = () => stopSession(f.home, f.path, f.record, t.signal);
  await f.save({ ...f.data, id: "another-environment" });
  await assert.rejects(stop(), /Invalid environment session owner/);
  await f.save({ ...f.data, scratch: { ...f.data.scratch, directory: f.directory.replaceAll(f.record.id.replaceAll("-", ""), "f".repeat(32)) } });
  await assert.rejects(stop(), /Invalid environment session owner/);
  const linked = join(f.home, "linked-owner");
  await f.save();
  await rename(f.owner, linked);
  await symlink(linked, f.owner);
  await assert.rejects(stop(), /Invalid environment session owner/);
  assert.deepEqual(calls, []);
  await rm(f.owner);
  await rename(linked, f.owner);
  const moved = join(f.staging, "moved");
  await rename(f.directory, moved);
  await symlink(moved, f.directory);
  await assert.rejects(stop(), /scratch is no longer a private directory/);
  assert.ok((await lstat(f.directory)).isSymbolicLink());
  await rm(f.directory);
  await mkdir(f.directory, { mode: 0o700 });
  await assert.rejects(stop(), /scratch was replaced/);
  assert.ok((await lstat(f.directory)).isDirectory());
  await rm(f.directory, { recursive: true });
  await rename(moved, f.directory);
  replace = async () => {
    await rename(f.directory, moved);
    await mkdir(f.directory, { mode: 0o700 });
  };
  await assert.rejects(stop(), /scratch was replaced/);
  assert.ok((await lstat(f.directory)).isDirectory());
  assert.equal(await interruptedSession(f.path, f.record), true);
  replace = undefined;
  await rm(f.directory, { recursive: true });
  await rename(moved, f.directory);
  await stop();
  await assert.rejects(lstat(f.directory), { code: "ENOENT" });
  assert.equal(await interruptedSession(f.path, f.record), false);
  assert.deepEqual(calls, [f.workspaceExport, f.workspaceExport, f.workspaceExport, f.scratchExport, f.workspaceExport, f.scratchExport]);
});

test("a refused scratch publication is already recorded and can be reconciled", { skip: unixSocketUnavailable }, async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "fes-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  let scratch, published, withdrawal;
  await using provider = createServer(async (req, res) => {
    if (req.method === "POST") {
      const chunks = [];
      for await (const bytes of req) chunks.push(bytes);
      const decoded = decodeJsonText(Buffer.concat(chunks).toString());
      assert.ok(decoded.ok);
      published = decoded.value;
      assert.equal(scratch.directory, dirname(published.directory));
      res.writeHead(409).end(JSON.stringify({ error: "publication refused" }));
    } else {
      withdrawal = [req.method, req.url];
      res.writeHead(404).end(JSON.stringify({ removed: false }));
    }
  });
  provider.listen(join(home, "control.sock"));
  await once(provider, "listening");
  const id = "SHA256:" + "a".repeat(64);
  await assert.rejects(openFleetSpan({}, {}, [{ id, name: "local" }], id, {},
    { home, mounts: [] }, { signal: t.signal }, { id: "b".repeat(32), async record(entry) { scratch = entry; } }),
    /publication refused/);
  assert.ok((await lstat(scratch.directory)).isDirectory());
  await releaseSpanScratch(home, scratch);
  assert.deepEqual(withdrawal, ["DELETE", "/exports/" + published.name]);
  await assert.rejects(lstat(scratch.directory), { code: "ENOENT" });
});

test("clean waits for a dead Span owner, an intact directory and a confirmed withdrawal", { skip: unixSocketUnavailable }, async t => {
  const f = await fixture(t);
  const module = new URL("../src/span-scratch.ts", import.meta.url).href;
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { createSpanScratch } from ${JSON.stringify(module)};
    process.send((await createSpanScratch(process.argv[1])).scratch);
    process.stdin.resume();
  `, f.home], { stdio: ["pipe", "ignore", "inherit", "ipc"] });
  const exited = once(child, "exit");
  let scratch;
  try {
    [scratch] = await Promise.race([once(child, "message"), exited.then(() => { throw new Error("No scratch created"); })]);
    assert.deepEqual(await cleanSpanScratch(f.home, false), []);
  } finally {
    child.kill("SIGKILL");
    await exited;
  }
  const { directory: path, publicationId } = scratch;
  const moved = join(f.staging, "moved");
  await rename(path, moved);
  await mkdir(path, { mode: 0o700 });
  await writeFile(join(path, "owner"), await readFile(join(moved, "owner")), { mode: 0o600 });
  assert.deepEqual(await cleanSpanScratch(f.home, true), []);
  await rm(path, { recursive: true });
  await rename(moved, path);
  const calls = [];
  let status = 503;
  await using provider = createServer((req, res) => {
    calls.push([req.method, req.headers["fabric-publication-id"]]);
    res.writeHead(status).end(JSON.stringify({ removed: false }));
  });
  provider.listen(join(f.home, "control.sock"));
  await once(provider, "listening");
  assert.deepEqual(await cleanSpanScratch(f.home, true), [{ path, action: "would remove" }]);
  assert.deepEqual(calls, []);
  assert.equal((await cleanSpanScratch(f.home, false))[0].action, "skipped");
  assert.ok((await lstat(path)).isDirectory());
  status = 404;
  assert.deepEqual(await cleanSpanScratch(f.home, false), [{ path, action: "removed" }]);
  assert.deepEqual(calls, [["DELETE", publicationId], ["DELETE", publicationId]]);
  assert.ok((await lstat(f.directory)).isDirectory(), "named sessions recover separately");
  await assert.rejects(lstat(path), { code: "ENOENT" });
});
