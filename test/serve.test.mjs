import "./private-home.mjs";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { serve } from "../packages/provider/src/serve.ts";

test("the asset server streams exact kernel bytes and answers HEAD without a body", async t => {
  const directory = await mkdtemp(join(tmpdir(), "unkernel-serve-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, "node"));
  const bytes = randomBytes(4 * 1024 * 1024);
  await writeFile(join(directory, "node/kernel.wasm"), bytes);
  const fetched = [];
  const server = await serve(directory, { onAsset: path => fetched.push(path) });
  t.after(() => server.close());
  const url = server.origin + "/node/kernel.wasm";
  const response = await fetch(url);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/wasm");
  assert.equal(response.headers.get("content-length"), String(bytes.length));
  assert.equal(response.headers.get("cross-origin-embedder-policy"), "require-corp");
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  const head = await fetch(url, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), String(bytes.length));
  assert.equal((await head.arrayBuffer()).byteLength, 0);

  const interrupted = await fetch(url);
  await interrupted.body.cancel();
  const retry = await fetch(url);
  assert.deepEqual(Buffer.from(await retry.arrayBuffer()), bytes);
  assert.deepEqual(fetched, Array(4).fill("/node/kernel.wasm"));
});

test("the span agent is served beside the remotes, where the Node remote's span expose looks for it", async t => {
  const directory = await mkdtemp(join(tmpdir(), "unkernel-serve-span-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, "span/linux-arm64"), { recursive: true });
  await writeFile(join(directory, "span/linux-arm64/fabric-span"), "agent");
  const server = await serve(directory);
  t.after(() => server.close());
  const response = await fetch(`${server.origin}/span/linux-arm64/fabric-span`);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "agent");
  const outside = await fetch(`${server.origin}/span/%2e%2e%2f%2e%2e%2foutside`);
  assert.equal(outside.status, 404);
  await outside.body?.cancel();
});

test("malformed requests and missing assets leave the server available", async t => {
  const directory = await mkdtemp(join(tmpdir(), "unkernel-serve-errors-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, "client"));
  await writeFile(join(directory, "client/index.html"), "ready");
  const server = await serve(directory);
  t.after(() => server.close());
  const malformed = await new Promise((resolve, reject) => {
    const req = request(server.origin, { path: "http://[" }, response => {
      response.resume();
      response.once("end", () => resolve(response.statusCode));
    });
    req.once("error", reject);
    req.end();
  });
  assert.equal(malformed, 400);
  for (const path of ["/missing", "/%ZZ", "/node/", "/node/%2e%2e%2f%2e%2e%2foutside"]) {
    const response = await fetch(server.origin + path);
    assert.equal(response.status, 404, path);
    await response.body?.cancel();
  }
  const response = await fetch(server.origin);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "ready");
});
