import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createFileExports } from "@fabric/provider/file-exports";
import { localExportControl } from "../src/membership.ts";
import { projectExport } from "../src/project.ts";
import { publicationIdHeader, publishExport, unshareCommand, withdrawExport } from "../src/share.ts";
import { unixSocketUnavailable } from "./support/unix-socket.ts";

const exporter = "SHA256:" + "1".repeat(64);
const name = "project-known";

async function fixture(t, handle = localExportControl) {
  const root = await mkdtemp(join(tmpdir(), "fep-"));
  const home = join(root, "home"), one = join(root, "one"), two = join(root, "two");
  t.after(() => rm(root, { recursive: true, force: true }));
  await Promise.all([mkdir(home, { mode: 0o700 }), mkdir(one), mkdir(two)]);
  const files = await createFileExports({ exporter, home, origin: () => "https://127.0.0.1:7700",
    liveMembers: async () => new Set([exporter]) });
  const requests = [];
  const server = createServer(async (request, response) => {
    requests.push([request.method, request.url, request.headers[publicationIdHeader]]);
    if (!await handle(request, response, files)) response.writeHead(404).end("{}");
  });
  t.after(async () => {
    await files.close();
    await server[Symbol.asyncDispose]();
  });
  server.listen(join(home, "control.sock"));
  await once(server, "listening");
  t.mock.property(process, "env", { ...process.env, FABRIC_HOME: home });
  t.mock.method(console, "log", () => {});
  return { home, one, two, files, requests };
}

test("disposing a project export preserves a manual replacement under its original name", { skip: unixSocketUnavailable }, async t => {
  const { home, one, two, files, requests } = await fixture(t);
  const original = await projectExport(home, one, [exporter], name);
  assert.equal(await unshareCommand([name]), 0);
  assert.deepEqual(files.list(), []);
  const { published, response } = await publishExport(home, { name, directory: two, mode: "rw", allow: "enrolled", ttlMs: 60_000 });
  assert.equal(published.directory, two);
  await original[Symbol.asyncDispose]();
  assert.deepEqual(files.list().map(entry => entry.name), [name]);
  assert.equal(response.destroyed, false);
  const [[, , originalId], , , withdrawal] = requests;
  assert.match(originalId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(withdrawal, ["DELETE", "/publications/" + name, originalId]);
  assert.equal(await unshareCommand([name]), 0);
  assert.deepEqual(files.list(), []);
});

test("conditional withdrawal requires the recorded publication ID and confirms matching removal", { skip: unixSocketUnavailable }, async t => {
  const { home, one, files } = await fixture(t);
  const publicationId = randomUUID();
  await using project = await projectExport(home, one, [exporter], name, publicationId);
  assert.equal(await withdrawExport(home, name, randomUUID()), false);
  await assert.rejects(withdrawExport(home, name, ""), /provider refused to remove/);
  assert.deepEqual(files.list().map(entry => entry.name), [name]);
  assert.equal(await withdrawExport(home, name, publicationId), true);
  assert.deepEqual(files.list(), []);
  assert.equal(await withdrawExport(home, name, publicationId), false);
});

test("an unknown publication route cannot confirm withdrawal or trigger name-only cleanup", { skip: unixSocketUnavailable }, async t => {
  const { home, requests } = await fixture(t, () => false);
  const id = randomUUID();
  await assert.rejects(withdrawExport(home, name, id), /provider refused to remove/);
  assert.deepEqual(requests, [["DELETE", "/publications/" + name, id]]);
});

test("disposing a project export withdraws the publication it created", { skip: unixSocketUnavailable }, async t => {
  const { home, one, files } = await fixture(t);
  const publish = t.mock.method(files, "publish");
  {
    await using project = await projectExport(home, one, [exporter], name);
    assert.equal(publish.mock.calls[0].arguments[0].ttlMs, 3_600_000);
    assert.deepEqual(files.list().map(entry => entry.name), [name]);
  }
  assert.deepEqual(files.list(), []);
});
