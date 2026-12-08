import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openSharedFilesystem } from "@fabric/client/filesystem-client";
import { filesystemBytesType, filesystemWriteHeader, parseJob } from "@fabric/contract";
import { mountJobShare, parseMountArgument, runShareCommand } from "@fabric/cli/share";

const exporter = `SHA256:${"1".repeat(64)}`;
const provider = `SHA256:${"2".repeat(64)}`;
const job = "job-one";
const identity = { provider, job };
const sessions = {
  approved: identity,
  "wrong-job": { provider, job: "job-two" },
  "wrong-provider": { provider: `SHA256:${"3".repeat(64)}`, job },
};
const flags = { read: true, write: false, append: false, truncate: false };

test("the share command names an export and the filesystem handler scopes each request", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const root = await mkdtemp(join(tmpdir(), "fabric-share-"));
  t.after(() => rm(root, { recursive: true }));
  await writeFile(join(root, "source"), "source");
  const options = {
    exporter, credentialHeaders: ["x-fixture-session"],
    authenticate: request => Object.hasOwn(sessions, request.headers["x-fixture-session"])
      ? sessions[request.headers["x-fixture-session"]] : undefined,
  };
  const lines = [];
  await using share = await runShareCommand([root, "--as", "fixtures"], options, line => lines.push(line));
  await using other = await runShareCommand([root], options, () => {});
  assert.match(lines[0], /as "fixtures" at http:\/\/127\.0\.0\.1:/);
  assert.equal(other.name, root.split("/").at(-1));
  const expiresAt = Date.now() + 1000;
  const rw = share.approve({ ...identity, mode: "rw", expiresAt });
  const ro = share.approve({ ...identity, mode: "ro", expiresAt });
  const second = share.approve({ ...identity, mode: "rw", expiresAt });

  async function post(op, args, { grant = rw, session = "approved", url = share.url } = {}) {
    const writing = op === "write";
    const response = await fetch(new URL("v1/filesystem", url), {
      method: "POST",
      headers: {
        "content-type": writing ? filesystemBytesType : "application/json",
        ...(writing && { [filesystemWriteHeader]: JSON.stringify(args.slice(0, 2)) }),
        ...(grant && { authorization: `Bearer ${grant.token}` }),
        ...(session && { "x-fixture-session": session }),
      },
      body: writing ? args[2] : JSON.stringify({ op, args }),
    });
    if (response.headers.get("content-type") === filesystemBytesType) {
      return { status: response.status, result: Buffer.from(await response.arrayBuffer()) };
    }
    return { status: response.status, ...await response.json() };
  }

  for (const attempt of [
    { grant: null }, { session: null }, { session: "wrong-job" }, { session: "wrong-provider" }, { url: other.url },
    { grant: { ...rw, token: "0".repeat(64) } },
  ]) {
    const reply = await post("getattr", ["/source"], attempt);
    assert.equal(reply.status, 401, JSON.stringify(reply));
    assert.equal(reply.error.code, "EACCES");
  }
  const { result: writer } = await post("open", ["/source", { ...flags, write: true }]);
  const { result: reader } = await post("open", ["/source", flags], { grant: ro });
  assert.equal(reader.writable, false);
  assert.deepEqual((await post("read", [reader.handle, 0, 6], { grant: ro })).result, Buffer.from("source"));
  for (const [op, args] of [
    ["create", ["/new", 0o644]], ["open", ["/source", { ...flags, write: true }]],
    ["open", ["/source", { ...flags, write: true, truncate: true }]],
    ["open", ["/source", { ...flags, append: true }]], ["mkdir", ["/dir", 0o755]],
    ["symlink", ["/new", "source"]], ["link", ["/source", "/new"]], ["remove", ["/source", false]],
    ["rename", ["/source", "/new"]], ["setattr", ["/source", { size: 0 }]],
    ["fileSetattr", [reader.handle, { size: 0 }]], ["write", [writer.handle, 0, Buffer.from("a")]],
  ]) {
    const reply = await post(op, args, { grant: ro });
    assert.equal(reply.status, 403, op);
    assert.equal(reply.error.code, "EROFS", op);
  }
  assert.equal((await post("closeFile", [writer.handle], { grant: second })).error.code, "EBADF");
  assert.equal((await post("read", [writer.handle, 0, 1], { grant: second })).error.code, "EBADF");
  assert.equal((await post("write", [writer.handle, 6, Buffer.from("!")])).result, 1);
  const forgedExpiry = { ...rw, expiresAt: expiresAt + 10_000 };
  t.mock.timers.tick(1000);
  for (const [op, args] of [["getattr", ["/source"]], ["write", [writer.handle, 0, Buffer.from("a")]]]) {
    const reply = await post(op, args, { grant: forgedExpiry });
    assert.equal(reply.status, 403, op);
    assert.equal(reply.error.code, "EACCES", op);
  }
  assert.equal(await readFile(join(root, "source"), "utf8"), "source!");
  assert.throws(() => share.approve({ ...identity, mode: "rw", expiresAt }), /expire in the future/);
});

test("the mount command pins the grant and rejects process jobs", async () => {
  const mount = parseMountArgument("fixtures:/work:ro");
  assert.deepEqual(parseMountArgument("fixtures:/work"), { export: "fixtures", at: "/work", mode: "rw" });
  assert.throws(() => parseMountArgument("fixtures:work"), /--mount/);
  const url = "http://127.0.0.1:6000/share/fixtures/";
  const grant = { export: mount.export, mode: mount.mode, exporter, job, url, token: "token", expiresAt: Date.now() + 10000 };
  const access = { exporter, job, url, fetch() { assert.fail("no filesystem request should be sent"); } };
  for (const patch of [{ export: "wrong" }, { job: "other" }, { exporter: provider }, { mode: "rw" }, { url: "https://wrong.invalid" }]) {
    assert.throws(() => openSharedFilesystem({ ...grant, ...patch }, { ...access, ...mount }), { code: "EACCES" });
  }
  assert.throws(() => openSharedFilesystem({ ...grant, expiresAt: 0 }, { ...access, ...mount }), /expired/);
  const process = parseJob({ isolation: "process", where: { kind: "workspace", cwd: "/workspace/fixtures" }, command: "true" });
  assert.ok(process.ok);
  const guest = { mount() { assert.fail("no mount should be attempted"); } };
  await assert.rejects(mountJobShare(process.value, guest, mount, grant, access), /native process and cannot mount an export/);
});

test("a shared filesystem honors read-only mode and expiry before sending a request", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const mount = parseMountArgument("fixtures:/work:ro");
  const url = "http://127.0.0.1:9/share/fixtures/";
  const expiresAt = Date.now() + 1000;
  const grant = { export: mount.export, mode: "ro", exporter, job, url, token: "token", expiresAt };
  let calls = 0;
  const fetch = () => {
    calls += 1;
    throw new Error("down");
  };
  const fs = openSharedFilesystem(grant, { export: mount.export, exporter, job, url, mode: "ro", fetch });
  const flags = { read: true, write: true, append: false, truncate: false };
  await assert.rejects(fs.open("/source", flags), { code: "EROFS" });
  await assert.rejects(fs.create("/new", 0o644), { code: "EROFS" });
  await assert.rejects(fs.mkdir("/dir", 0o755), { code: "EROFS" });
  assert.equal(calls, 0);
  await assert.rejects(fs.getattr("/source"), { code: "ENOTCONN" });
  assert.equal(calls, 1);
  t.mock.timers.tick(1000);
  await assert.rejects(fs.getattr("/source"), { code: "EACCES" });
  await assert.rejects(fs.open("/source", { ...flags, write: false }), { code: "EACCES" });
  assert.equal(calls, 1);
});
