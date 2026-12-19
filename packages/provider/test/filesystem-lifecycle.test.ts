import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createFilesystemServer } from "../src/filesystem-provider.ts";

test("disposing the filesystem server refuses a request whose body arrives after shutdown begins", { timeout: 5000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "fabric-filesystem-close-"));
  const token = "filesystem-lifecycle-test";
  const filesystem = await createFilesystemServer({ root, token });
  const arrived = Promise.withResolvers<void>();
  filesystem.on("request", incoming => {
    if (incoming.headers["x-delayed"]) arrived.resolve();
  });
  filesystem.listen(0, "127.0.0.1");
  await once(filesystem, "listening");
  t.after(async () => {
    filesystem.closeAllConnections();
    await filesystem[Symbol.asyncDispose]().catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  const address = filesystem.address();
  assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}/v1/filesystem`;
  await writeFile(join(root, "source"), "source");
  const body = JSON.stringify({ op: "open", args: ["/source", { read: true, write: false, truncate: false, append: false }] });
  const opened = await fetch(url, {
    method: "POST", headers: { authorization: `Bearer ${token}` }, body,
  });
  assert.equal(opened.status, 200);
  await opened.text();

  const delayed = request(url, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-length": Buffer.byteLength(body), "x-delayed": "true", connection: "close" },
  });
  const answered = once(delayed, "response");
  delayed.flushHeaders();
  await arrived.promise;
  const disposed = filesystem[Symbol.asyncDispose]();
  delayed.end(body);
  const [response] = await answered;
  response.resume();
  await once(response, "end");
  assert.equal(response.statusCode, 503);
  await disposed;
  await filesystem[Symbol.asyncDispose]();
});
