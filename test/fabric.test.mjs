import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { sharedMemory64LimitMiB } from "../federation/fabric/capabilities.mjs";
import { hostKey, resolveNative } from "../federation/fabric/native.mjs";
import { normalizePolicy, pagerArguments } from "../federation/fabric/policy.mjs";
import { openPeer } from "../federation/fabric/transport.mjs";

test("page policies map to the native pager's arguments", () => {
  assert.deepEqual(pagerArguments(normalizePolicy({ predictor: "off" })), [false, true, false, false, 2, false, false, null, "heuristic"]);
  assert.deepEqual(pagerArguments(normalizePolicy({ predictor: "window", window: 32, compression: "lz4" })),
    [true, true, true, false, 32, false, false, null, "heuristic"]);
  assert.deepEqual(pagerArguments(normalizePolicy({ predictor: "first-order" })), [true, true, false, true, 2, false, false, null, "heuristic"]);
  assert.deepEqual(pagerArguments(normalizePolicy({ predictor: "contextual", ownership: "logistic" })),
    [true, true, false, true, 2, true, true, null, "logistic"]);
  assert.throws(() => normalizePolicy({ predictor: "contextual", window: 8 }), /Only the window predictor/);
  assert.throws(() => normalizePolicy({ window: 64 }), /2\.\.32/);
  assert.throws(() => normalizePolicy({ compression: "cuda" }), /Unknown page codec/);
});

test("the engine's shared memory64 limit is measured without allocating", () => {
  const limit = sharedMemory64LimitMiB();
  assert.ok(limit >= 4096, `limit ${limit}`);
});

async function remote(t, files) {
  const directory = await mkdtemp(join(tmpdir(), "uk-native-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, "native", hostKey()), { recursive: true });
  const manifest = {};
  for (const [name, { file, bytes, digest }] of Object.entries(files)) {
    await writeFile(join(directory, "native", hostKey(), file), bytes);
    manifest[name] = { file, sha256: digest ?? createHash("sha256").update(bytes).digest("hex") };
  }
  await writeFile(join(directory, "native/manifest.json"), JSON.stringify({ [hostKey()]: manifest }));
  return directory;
}

test("native artifacts resolve from disk and HTTP remotes after digest checks", async t => {
  const bytes = Buffer.from("#!/bin/sh\nexit 0\n");
  const directory = await remote(t, { tool: { file: "tool", bytes }, bad: { file: "bad", bytes, digest: "0".repeat(64) } });
  const base = pathToFileURL(directory + "/");
  assert.equal((await resolveNative("tool", { base })).path, join(directory, "native", hostKey(), "tool"));
  await assert.rejects(resolveNative("bad", { base }), /digest/);
  assert.match((await resolveNative("absent", { base })).reason, /ships no absent/);

  const server = createServer(async (request, response) => {
    try { response.end(await readFile(join(directory, decodeURIComponent(request.url)))); }
    catch { response.writeHead(404).end(); }
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const cache = join(directory, "cache");
  const http = new URL(`http://127.0.0.1:${server.address().port}/`);
  const { path } = await resolveNative("tool", { base: http, cache });
  assert.deepEqual(await readFile(path), bytes);
  assert.equal((await stat(cache)).mode & 0o777, 0o700);
  assert.equal((await stat(path)).mode & 0o777, 0o700);
  await assert.rejects(resolveNative("bad", { base: http, cache }), /digest/);
  await chmod(cache, 0o755);
  await assert.rejects(resolveNative("tool", { base: http, cache }), /owner-only/);
});

test("the unix transport pairs both fabric streams", { skip: process.platform === "win32" }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "uk-peer-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await chmod(directory, 0o755);
  await assert.rejects(openPeer("primary", { kind: "unix", directory }), /owner-only/);
  await chmod(directory, 0o700);
  let listening;
  const ready = new Promise(resolve => { listening = resolve; });
  const secondary = openPeer("secondary", { kind: "unix", directory }, { onListening: listening });
  await ready;
  const primary = await openPeer("primary", { kind: "unix", directory });
  const remote = await secondary;
  primary.control.write("control");
  primary.paging.write("paging");
  remote.control.resume();
  remote.paging.resume();
  assert.equal(String((await once(remote.control, "data"))[0]), "control");
  assert.equal(String((await once(remote.paging, "data"))[0]), "paging");
  await Promise.all([primary.close(), remote.close()]);
  await assert.rejects(openPeer("primary", { kind: "rdma", directory }), /coordinate exchange/);
});
