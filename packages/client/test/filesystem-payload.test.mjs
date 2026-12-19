import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { peerOperation } from "@fabric/contract/peer";
import { openPeerMount } from "../src/peer-mount.ts";
import { createFilesystemPayloadAccumulator, filesystemFromOperations } from "../src/filesystem-client.ts";

function filesystem(request, payloads) {
  return filesystemFromOperations(request, undefined, { payloads });
}

function scriptedRequest({ read, write, failRead = false, failWrite = false } = {}) {
  const calls = [];
  return {
    calls,
    async request(op, args, transfer) {
      calls.push({ op, args: structuredClone(args), transfer });
      if (op === "create") return { handle: "1", writable: true };
      if (op === "read") {
        if (failRead) throw Object.assign(new Error("read failed"), { code: "EIO" });
        return read?.(args[2], args) ?? new Uint8Array(0);
      }
      if (op === "write") {
        if (failWrite) throw Object.assign(new Error("write failed"), { code: "EIO" });
        return write?.(transfer, args[1]) ?? transfer.byteLength;
      }
      if (op === "closeFile") return null;
      throw new Error(`unexpected operation ${op}`);
    },
  };
}

test("counts completed partial read and write payloads, not requested lengths", async () => {
  const payloads = createFilesystemPayloadAccumulator();
  const script = scriptedRequest({
    read: (requested, args) => args[1] === 0 ? new Uint8Array([1, 2, 3, 4, 5, 6]) : new Uint8Array(),
    write: bytes => 3,
  });
  const fs = filesystem(script.request, payloads);
  const file = await fs.create("/out", 0o644);

  assert.equal((await file.read(0, 10)).byteLength, 6);
  assert.equal((await file.read(6, 10)).byteLength, 0);
  assert.equal(await file.write(0, Buffer.from("abcdefgh")), 3);

  assert.equal(script.calls[1].args[2], 10);
  assert.equal(script.calls[3].transfer.byteLength, 8);
  assert.deepEqual(payloads.snapshot(), { readBytes: 6, writeBytes: 3 });
});

test("failed and malformed file payloads add no bytes", async () => {
  const failedRead = createFilesystemPayloadAccumulator();
  const readScript = scriptedRequest({ failRead: true });
  const readFile = await filesystem(readScript.request, failedRead).create("/in", 0o644);
  await assert.rejects(readFile.read(0, 8), { code: "EIO" });
  assert.deepEqual(failedRead.snapshot(), { readBytes: 0, writeBytes: 0 });

  const failedWrite = createFilesystemPayloadAccumulator();
  const writeScript = scriptedRequest({ failWrite: true });
  const writeFile = await filesystem(writeScript.request, failedWrite).create("/out", 0o644);
  await assert.rejects(writeFile.write(0, Buffer.from("abc")), { code: "EIO" });
  assert.deepEqual(failedWrite.snapshot(), { readBytes: 0, writeBytes: 0 });

  const badRead = createFilesystemPayloadAccumulator();
  const tooLong = scriptedRequest({ read: () => new Uint8Array(11) });
  const badReadFile = await filesystem(tooLong.request, badRead).create("/in", 0o644);
  await assert.rejects(badReadFile.read(0, 10), { code: "EPROTO" });
  assert.deepEqual(badRead.snapshot(), { readBytes: 0, writeBytes: 0 });

  for (const badCount of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    const badWrite = createFilesystemPayloadAccumulator();
    const script = scriptedRequest({ write: () => badCount });
    const file = await filesystem(script.request, badWrite).create("/out", 0o644);
    await assert.rejects(file.write(0, Buffer.from("abc")), { code: "EPROTO" });
    assert.deepEqual(badWrite.snapshot(), { readBytes: 0, writeBytes: 0 });
  }

  const tooManyWritten = createFilesystemPayloadAccumulator();
  const script = scriptedRequest({ write: bytes => bytes.byteLength + 1 });
  const file = await filesystem(script.request, tooManyWritten).create("/out", 0o644);
  await assert.rejects(file.write(0, Buffer.from("abc")), { code: "EPROTO" });
  assert.deepEqual(tooManyWritten.snapshot(), { readBytes: 0, writeBytes: 0 });
});

test("one accumulator is shared by a job's mounts and separate jobs stay isolated", async () => {
  const shared = createFilesystemPayloadAccumulator();
  const first = scriptedRequest({ read: () => new Uint8Array(4), write: () => 2 });
  const second = scriptedRequest({ read: () => new Uint8Array(7), write: bytes => bytes.byteLength });
  const firstFile = await filesystem(first.request, shared).create("/a", 0o644);
  const secondFile = await filesystem(second.request, shared).create("/b", 0o644);

  await firstFile.read(0, 4);
  await firstFile.write(0, Buffer.from("xy"));
  await secondFile.read(0, 7);
  await secondFile.write(0, Buffer.from("zzz"));
  assert.deepEqual(shared.snapshot(), { readBytes: 11, writeBytes: 5 });

  const other = createFilesystemPayloadAccumulator();
  const isolated = scriptedRequest({ read: () => new Uint8Array(9) });
  const otherFile = await filesystem(isolated.request, other).create("/c", 0o644);
  await otherFile.read(0, 9);
  assert.deepEqual(other.snapshot(), { readBytes: 9, writeBytes: 0 });
  assert.deepEqual(shared.snapshot(), { readBytes: 11, writeBytes: 5 });
});

test("a counter beyond the safe-integer wire range is unavailable", () => {
  for (const overflow of ["read", "write"]) {
    const payloads = createFilesystemPayloadAccumulator();
    if (overflow === "read") {
      payloads.addRead(Number.MAX_SAFE_INTEGER);
      payloads.addRead(1);
      payloads.addWrite(2);
    } else {
      payloads.addWrite(Number.MAX_SAFE_INTEGER);
      payloads.addWrite(1);
      payloads.addRead(2);
    }
    assert.equal(payloads.snapshot(), undefined);
  }
  const boundary = createFilesystemPayloadAccumulator();
  boundary.addRead(Number.MAX_SAFE_INTEGER);
  boundary.addWrite(0);
  assert.deepEqual(boundary.snapshot(), { readBytes: Number.MAX_SAFE_INTEGER, writeBytes: 0 });
});

test("invalid contributions make both totals unavailable", () => {
  for (const invalid of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, "4"]) {
    const readInvalid = createFilesystemPayloadAccumulator();
    readInvalid.addWrite(5);
    readInvalid.addRead(invalid);
    assert.equal(readInvalid.snapshot(), undefined);

    const writeInvalid = createFilesystemPayloadAccumulator();
    writeInvalid.addRead(5);
    writeInvalid.addWrite(invalid);
    assert.equal(writeInvalid.snapshot(), undefined);
  }
});

test("openPeerMount counts actual TLS read bytes and successful write counts", async () => {
  const grant = {
    export: "fixtures", mode: "rw", job: "job-peer",
    exporter: `SHA256:${"a".repeat(64)}`, url: "https://127.0.0.1:1",
    token: "token", expiresAt: Date.now() + 60_000,
  };
  const attr = { type: "file", mode: 0o644, uid: 0, gid: 0, size: "100", dev: "0", ino: "1",
    nlink: "1", atimeMs: "0", mtimeMs: "0", ctimeMs: "0", version: 1 };
  const frames = {
    signal: new AbortController().signal,
    newStream: () => 7,
    retain: () => () => {},
    async exchange(call) {
      if (call.operation === peerOperation.mount || call.operation === peerOperation.unmount) {
        return Buffer.from(JSON.stringify({ result: null }));
      }
      if (call.operation === peerOperation.write) return Buffer.from(JSON.stringify({ result: 3 }));
      if (call.operation === peerOperation.read) return Buffer.from([9, 8, 7, 6, 5]);
      if (call.operation === peerOperation.path) {
        return Buffer.from(JSON.stringify({ result: { handle: "1", writable: true, attr } }));
      }
      throw new Error(`unexpected operation ${call.operation}`);
    },
  };
  const session = {
    frames,
    native: undefined,
    async filesystem(_stream, command) {
      const code = command[0];
      if (code === 3) return Buffer.from(JSON.stringify({ result: { handle: "1", writable: true, attr } }));
      throw new Error(`unexpected path command ${code}`);
    },
  };
  const sessions = { connect: async () => session };
  const payloads = createFilesystemPayloadAccumulator();
  const fs = await openPeerMount(sessions, { id: grant.exporter, url: grant.url }, grant, grant,
    AbortSignal.timeout(30_000), payloads);
  const file = await fs.open("/data", { read: true, write: true, truncate: false, append: false });
  assert.equal((await file.read(0, 10)).byteLength, 5);
  assert.equal(await file.write(0, Buffer.from("abcdef")), 3);
  assert.deepEqual(payloads.snapshot(), { readBytes: 5, writeBytes: 3 });
  await fs.close();
});
