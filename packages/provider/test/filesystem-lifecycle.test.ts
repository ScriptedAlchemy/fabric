import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createFilesystemServer } from "../src/filesystem-provider.ts";

test("disposing an embedded filesystem refuses a request whose body arrives after shutdown", { timeout: 5000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "fabric-filesystem-close-"));
  const token = "filesystem-lifecycle-test";
  const filesystem = await createFilesystemServer({ root, token });
  const arrived = Promise.withResolvers<void>();
  const server = createServer((incoming, outgoing) => {
    void filesystem.handleRequest(incoming, outgoing);
    if (incoming.headers["x-delayed"]) arrived.resolve();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await server[Symbol.asyncDispose]();
    await filesystem[Symbol.asyncDispose]().catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  const address = server.address();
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
    headers: { authorization: `Bearer ${token}`, "content-length": Buffer.byteLength(body), "x-delayed": "true" },
  });
  const answered = once(delayed, "response");
  delayed.flushHeaders();
  await arrived.promise;
  const disposed = await Promise.allSettled([filesystem[Symbol.asyncDispose]()]);
  delayed.end(body);
  const [response] = await answered;
  response.resume();
  await once(response, "end");
  assert.equal(response.statusCode, 503);
  assert.equal(disposed[0]?.status, "fulfilled");
  await filesystem[Symbol.asyncDispose]();
});
