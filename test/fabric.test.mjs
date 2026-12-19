import "./private-home.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { sharedMemory64LimitMiB } from "@fabric/guest/capabilities";
import { hostKey, resolveNative } from "@fabric/guest/native";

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
    manifest[name] = { file, sha256: digest };
  }
  await writeFile(join(directory, "native/manifest.json"), JSON.stringify({ [hostKey()]: manifest }));
  return directory;
}

test("native artifacts resolve from disk and HTTP remotes after digest checks", async t => {
  const bytes = Buffer.from("#!/bin/sh\nexit 0\n");
  const directory = await remote(t, {
    tool: { file: "tool", bytes, digest: createHash("sha256").update(bytes).digest("hex") },
    bad: { file: "bad", bytes, digest: "0".repeat(64) },
  });
  const base = pathToFileURL(directory + "/");
  assert.equal((await resolveNative("tool", { base })).path, join(directory, "native", hostKey(), "tool"));
  await assert.rejects(resolveNative("bad", { base }), /digest/);
  assert.match((await resolveNative("absent", { base })).reason, /ships no absent/);

  const downloading = Promise.withResolvers();
  const stalled = Promise.withResolvers();
  let requests = 0;
  const server = createServer(async (request, response) => {
    if (request.url.startsWith("/stall/")) {
      stalled.resolve();
      return;
    }
    if (request.url.endsWith("/tool")) {
      if (++requests === 2) downloading.resolve();
      await downloading.promise;
    }
    try { response.end(await readFile(join(directory, decodeURIComponent(request.url)))); }
    catch { response.writeHead(404).end(); }
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const cache = join(directory, "cache");
  const http = new URL(`http://127.0.0.1:${server.address().port}/`);
  const [{ path }, second] = await Promise.all([resolveNative("tool", { base: http, cache }), resolveNative("tool", { base: http, cache })]);
  assert.equal(second.path, path);
  const abort = new AbortController();
  const held = resolveNative("tool", { base: new URL("stall/", http), cache, signal: abort.signal });
  await stalled.promise;
  abort.abort(new Error("cancel native manifest"));
  await assert.rejects(held, /cancel native manifest/);
  assert.deepEqual(await readFile(path), bytes);
  assert.equal((await stat(cache)).mode & 0o777, 0o700);
  assert.equal((await stat(path)).mode & 0o777, 0o700);
  await assert.rejects(resolveNative("bad", { base: http, cache }), /digest/);
  await chmod(cache, 0o755);
  await assert.rejects(resolveNative("tool", { base: http, cache }), /owner-only/);
});
