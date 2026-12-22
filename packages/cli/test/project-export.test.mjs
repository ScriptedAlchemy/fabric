import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs, { mkdir, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { rootCertificates, TLSSocket } from "node:tls";
import { parseMountGrantJson } from "@fabric/contract";
import { certificateIdentity } from "@fabric/contract/membership-tls";
import { createFileExports } from "@fabric/provider/file-exports";
import { localExportControl } from "../src/membership.ts";
import { projectExport } from "../src/project.ts";
import { publicationIdHeader, publishExport, shareCommand, unshareCommand, withdrawExport } from "../src/share.ts";
import { unixSocketUnavailable } from "./support/unix-socket.ts";

const certificate = rootCertificates[0];
const exporter = certificateIdentity(certificate);
const name = "project-known";

async function fixture(t, handle = localExportControl) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "fep-")));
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
  const original = await projectExport(home, { directory: one, providers: [exporter], name });
  assert.equal(await unshareCommand([name], new AbortController().signal), 0);
  assert.deepEqual(files.list(), []);
  const { published, response } = await publishExport(home, { name, directory: two, mode: "rw", allow: "enrolled", ttlMs: 60_000 });
  assert.equal(published.directory, two);
  await original[Symbol.asyncDispose]();
  assert.deepEqual(files.list().map(entry => entry.name), [name]);
  assert.equal(response.destroyed, false);
  const [[, , originalId], , , withdrawal] = requests;
  assert.match(originalId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(withdrawal, ["DELETE", "/exports/" + name, originalId]);
  assert.equal(await unshareCommand([name], new AbortController().signal), 0);
  assert.deepEqual(files.list(), []);
});

test("conditional withdrawal requires the recorded publication ID and confirms matching removal", { skip: unixSocketUnavailable }, async t => {
  const { home, one, files } = await fixture(t);
  const publicationId = randomUUID();
  await using project = await projectExport(home, { directory: one, providers: [exporter], name, publicationId });
  assert.equal(await withdrawExport(home, name, randomUUID()), false);
  await assert.rejects(withdrawExport(home, name, ""), /provider refused to remove/);
  assert.deepEqual(files.list().map(entry => entry.name), [name]);
  assert.equal(await withdrawExport(home, name, publicationId), true);
  assert.deepEqual(files.list(), []);
  assert.equal(await withdrawExport(home, name, publicationId), false);
});

test("overlapping withdrawals wait for a writer after its publication connection closes", { skip: unixSocketUnavailable }, async t => {
  const publicationId = randomUUID();
  const ownerClosed = Promise.withResolvers();
  const bothDeleting = Promise.withResolvers();
  const deleting = [];
  const { home, one, two, files } = await fixture(t, (request, response, files) => {
    if (request.method === "POST" && request.headers[publicationIdHeader] === publicationId) {
      response.once("close", ownerClosed.resolve);
    }
    const handled = localExportControl(request, response, files);
    if (request.method === "DELETE" && request.headers[publicationIdHeader] === publicationId) {
      deleting.push(response);
      if (deleting.length === 2) bothDeleting.resolve();
    }
    return handled;
  });
  const publication = { name, directory: one, mode: "rw", allow: "enrolled", ttlMs: 60_000 };
  const { response } = await publishExport(home, publication, publicationId);
  const request = Object.assign(Readable.from([Buffer.from(JSON.stringify({
    audience: exporter, export: name, job: randomUUID(), mode: "rw",
  }))]), { method: "POST", headers: {}, socket: Object.assign(Object.create(TLSSocket.prototype), {
    getProtocol: () => "TLSv1.3", getPeerCertificate: () => ({ raw: Buffer.from(certificate) }),
  }) });
  let grant;
  await files.route(request, {
    writeHead(status) { assert.equal(status, 200); },
    end(body) {
      const result = parseMountGrantJson(body.toString());
      assert.ok(result.ok);
      grant = result.value;
    },
  }, "/v1/files/grants");
  const mount = await files.openLocal(grant, t.signal);
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const target = join(one, "old-writer");
  const hostMkdir = fs.mkdir;
  const mocked = t.mock.method(fs, "mkdir", async (path, options) => {
    if (path === target) {
      entered.resolve();
      await resume.promise;
    }
    return hostMkdir(path, options);
  });
  syncBuiltinESMExports();
  const writing = mount.execute({ op: "mkdir", args: ["/old-writer", 0o755, {}] });
  const writeResult = Promise.allSettled([writing]);
  let withdrawals;
  try {
    await Promise.race([entered.promise, writing.then(() => assert.fail("The writer did not enter mkdir"))]);
    response.destroy();
    await ownerClosed.promise;
    assert.deepEqual(files.list(), []);
    await assert.rejects(mount.execute({ op: "mkdir", args: ["/late", 0o755, {}] }), { code: "EACCES" });
    withdrawals = Promise.allSettled([withdrawExport(home, name, publicationId), withdrawExport(home, name, publicationId)]);
    await bothDeleting.promise;
    assert.equal(await withdrawExport(home, name, randomUUID()), false);
    const replacement = { ...publication, directory: two };
    await assert.rejects(publishExport(home, replacement), /still being retired/);
    const other = await publishExport(home, { ...replacement, name: "unrelated" });
    assert.equal(await withdrawExport(home, other.published.name), true);
    assert.ok(deleting.every(response => !response.headersSent), "neither DELETE may finish while the old writer is held");

    resume.resolve();
    assert.deepEqual(await withdrawals, [{ status: "fulfilled", value: true }, { status: "fulfilled", value: true }]);
    await writing;
    assert.ok((await stat(target)).isDirectory());
    assert.equal((await publishExport(home, replacement)).published.name, name);
    assert.equal(await withdrawExport(home, name, publicationId), false);
    assert.equal(await withdrawExport(home, name), true);
  } finally {
    resume.resolve();
    await writeResult;
    await withdrawals;
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
});

test("a bare 404 cannot confirm withdrawal or trigger name-only cleanup", { skip: unixSocketUnavailable }, async t => {
  const { home, requests } = await fixture(t, () => false);
  const id = randomUUID();
  await assert.rejects(withdrawExport(home, name, id), /provider refused to remove/);
  assert.deepEqual(requests, [["DELETE", "/exports/" + name, id]]);
});

test("disposing a project export withdraws the publication it created", { skip: unixSocketUnavailable }, async t => {
  const { home, one, files } = await fixture(t);
  const publish = t.mock.method(files, "publish");
  {
    await using project = await projectExport(home, { directory: one, providers: [exporter], name });
    assert.equal(publish.mock.calls[0].arguments[0].ttlMs, 3_600_000);
    assert.deepEqual(files.list().map(entry => entry.name), [name]);
  }
  assert.deepEqual(files.list(), []);
});

for (const command of ["share", "unshare"]) {
  test(`cancelling ${command} closes a silent control request`, { skip: unixSocketUnavailable }, async t => {
    const opened = Promise.withResolvers();
    const { one } = await fixture(t, (_request, response) => {
      opened.resolve({ closed: once(response, "close") });
      return true;
    });
    const pending = new AbortController();
    const action = command === "share" ? shareCommand([one], pending.signal) : unshareCommand([name], pending.signal);
    const { closed } = await opened.promise;
    const rejected = assert.rejects(action, /abort/i);
    pending.abort();
    await rejected;
    await closed;
  });
}

for (const headers of [false, true]) {
  test(`cancelling export setup closes a silent provider ${headers ? "after" : "before"} headers`, { skip: unixSocketUnavailable }, async t => {
    const opened = Promise.withResolvers();
    const { home, one } = await fixture(t, (_request, response) => {
      if (headers) response.writeHead(200).flushHeaders();
      opened.resolve({ closed: once(response, "close") });
      return true;
    });
    const pending = new AbortController();
    const connecting = projectExport(home, { directory: one, providers: [exporter], name, signal: pending.signal });
    const { closed } = await opened.promise;
    const rejected = assert.rejects(connecting, /abort|closed the export/i);
    pending.abort();
    await rejected;
    await closed;
  });
}

test("an export that ends without a description fails setup", { skip: unixSocketUnavailable }, async t => {
  const { home, one } = await fixture(t, (_request, response) => {
    response.writeHead(200).end("{}");
    return true;
  });
  await assert.rejects(projectExport(home, { directory: one, providers: [exporter], name }), /closed the export before describing it/);
});

test("a stalled export reports the local publication phase", { skip: unixSocketUnavailable }, async t => {
  const opened = Promise.withResolvers();
  const { home, one } = await fixture(t, (_request, response) => {
    response.writeHead(200).flushHeaders();
    opened.resolve();
    return true;
  });
  const deadline = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => deadline.signal);
  const connecting = projectExport(home, { directory: one, providers: [exporter], name });
  await opened.promise;
  deadline.abort();
  await assert.rejects(connecting, /Timed out publishing project-known on the local provider/);
});

test("publication deadlines stop at readiness and a silent withdrawal never reports success", { skip: unixSocketUnavailable }, async t => {
  const removing = Promise.withResolvers();
  const { home, one, files } = await fixture(t, (request, response, exports) => {
    if (request.method !== "DELETE") return localExportControl(request, response, exports);
    removing.resolve();
    return true;
  });
  const deadlines = [];
  t.mock.method(AbortSignal, "timeout", () => {
    const clock = new AbortController();
    deadlines.push(clock);
    return clock.signal;
  });
  const pending = new AbortController();
  const project = await projectExport(home, { directory: one, providers: [exporter], name, signal: pending.signal });
  pending.abort();
  for (const clock of deadlines.splice(0)) clock.abort();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(files.list().length, 1);
  const disposing = project[Symbol.asyncDispose]();
  await removing.promise;
  const refused = assert.rejects(disposing, /Timed out withdrawing project-known from the local provider. Cleanup is unconfirmed/);
  for (const clock of deadlines) clock.abort();
  await refused;
  await project.closed;
});
