import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { parseJob, parseJobId, parseJobOutcome, parseMountGrant } from "../src/index.ts";
import {
  decodePeerHeader, decodePeerOpened, decodePeerPath, decodePeerPathAttributes, decodePeerWalk, encodePeerHeader, encodePeerPathResult,
  encodePeerJobPieces, encodePeerJobReply, encodePeerJobStart, encodePeerPath, parsePeerJobReply, parsePeerJobStart,
  encodePeerJobInput, encodePeerJobInputReply, parsePeerJobInput, parsePeerJobInputReply, peerBulkBytes, peerJobControl,
  peerJobInputErrors, peerJobPieces, peerJobRecordReader, peerOperation, parsePeerFilesystemReply,
  isUnboundMountName, newUnboundMountName, jobInputWindowBytes, jobInputWriter, pipeJobInput,
} from "../src/peer.ts";
import { doneOutcome, guestJob, providerId } from "./fixtures.ts";
import { decodeJsonText } from "../src/validation.ts";
import { isRecord } from "../src/wire.ts";

const vectors = readFileSync(new URL("../../../test/fixtures/peer-frame-headers.txt", import.meta.url), "utf8").trim();

test("the peer codec agrees with the native header vectors", () => {
  for (const row of vectors.split("\n")) {
    const [name, hex] = row.split(" ");
    assert.ok(hex);
    const bytes = Buffer.from(hex, "hex");
    if (name === "valid_page_release") {
      const header = decodePeerHeader(bytes);
      assert.deepEqual(header, {
        sequence: 0x0102030405060708n, request: 0x0102030405060708n, offset: 0n,
        serviceNs: 0n, readNs: 0n, verifyNs: 0n, stream: 0x82345678, handle: 0x11223344,
        length: 0, requested: 0, error: 0, operation: peerOperation.filesystemPageRelease, direction: 0,
        tag: Uint8Array.from({ length: 16 }, (_, index) => index),
      });
      assert.deepEqual(Buffer.from(encodePeerHeader(header)), bytes);
      for (const invalid of [{ stream: 0 }, { handle: 0 }, { offset: 1n }, { requested: 1 }, { length: 1 }]) {
        assert.throws(() => encodePeerHeader({ ...header, ...invalid }), RangeError);
      }
      continue;
    }
    if (name !== "valid" && name !== "valid_path") {
      assert.throws(() => decodePeerHeader(bytes), RangeError, name);
      continue;
    }
    const header = decodePeerHeader(bytes);
    assert.deepEqual(header, {
      sequence: 0x0102030405060708n, request: 0x1122334455667788n, offset: 0x0102131425263738n,
      serviceNs: 11n, readNs: 22n, verifyNs: 33n, stream: 0x82345678, handle: 0x11223344,
      length: 4096, requested: 8192, error: 0, operation: name === "valid" ? peerOperation.read : peerOperation.path, direction: 1,
      tag: Uint8Array.from({ length: 16 }, (_, index) => index),
    });
    assert.deepEqual(Buffer.from(encodePeerHeader(header)), bytes);
  }
});

test("peer path flags and native decimal attribute values have one wire shape", () => {
  const args = ["/src/main", { read: true, write: true, truncate: true, append: false }];
  const body = encodePeerPath("open", args);
  assert.ok(body);
  assert.deepEqual([...body], [3, 7, 47, 115, 114, 99, 47, 109, 97, 105, 110]);
  assert.deepEqual(decodePeerPath(body), { op: "open", args });
  const raw = decodeJsonText('{"size":"128","nlink":"1","atimeMs":"0.10000000000000001","mtimeMs":"1","ctimeMs":"2"}');
  assert.ok(raw.ok);
  assert.ok(isRecord(raw.value));
  assert.deepEqual(decodePeerPathAttributes(raw.value), { size: 128, nlink: 1, atimeMs: 0.1, mtimeMs: 1, ctimeMs: 2 });
});

test("a peer walk carries the joined path and how many names to resolve, and its result one set of attributes per name", () => {
  const walk = encodePeerPath("walk", ["/src", ["lib", "main.ts"]]);
  assert.ok(walk);
  assert.deepEqual([...walk], [6, 2, ...Buffer.from("/src/lib/main.ts")]);
  assert.deepEqual(decodePeerPath(walk), { op: "walk", args: ["/src", ["lib", "main.ts"]] });
  const fromRoot = encodePeerPath("walk", ["/", ["src"]]);
  assert.ok(fromRoot);
  assert.deepEqual(decodePeerPath(fromRoot), { op: "walk", args: ["/", ["src"]] });
  for (const names of [[], ["."], [".."], ["a/b"], [""], ["a\0"], ["n".repeat(256)], Array(17).fill("a"), "src"]) {
    assert.throws(() => encodePeerPath("walk", ["/", names]), TypeError, JSON.stringify(names));
  }
  for (const body of [[6, 0, 47, 97], [6, 2, 47, 97], [6, 17, 47, 97], [6, 1, 47], [6, 1, 47, 97, 47, 46, 46], [1, 1, 47, 97]]) {
    assert.throws(() => decodePeerPath(Uint8Array.from(body)), TypeError, JSON.stringify(body));
  }
  const attr = { type: "dir", mode: 493, size: 4096, nlink: 2, atimeMs: 1.5, mtimeMs: 2, ctimeMs: 3, ino: "7", dev: "9", version: 5 };
  const sent = (value: unknown) => {
    const decoded = decodeJsonText(JSON.stringify(value));
    assert.ok(decoded.ok);
    return decoded.value;
  };
  const { version: _version, ...plain } = attr;
  assert.deepEqual(decodePeerWalk(sent(encodePeerPathResult("walk", [attr, { ...attr, type: "file" }])), 2), [plain, { ...plain, type: "file" }]);
  const one = sent(encodePeerPathResult("getattr", attr));
  assert.ok(isRecord(one));
  assert.throws(() => decodePeerWalk([], 2), TypeError);
  assert.throws(() => decodePeerWalk([one, one, one], 2), TypeError, "more attributes than names");
  assert.throws(() => decodePeerWalk([{ ...one, size: 4096 }], 2), TypeError, "decimals travel as text");
  assert.deepEqual(decodePeerOpened(sent(encodePeerPathResult("open", { handle: "3", writable: false, attr }))), { handle: "3", writable: false, attr: plain });
  assert.throws(() => decodePeerOpened({ handle: "3", writable: false }), TypeError, "an open answers its attributes");
  assert.throws(() => decodePeerOpened({ handle: "3", writable: false, attr: one, extra: 1 }), TypeError);
});

test("peer lock requests use one parsed 28-byte path frame", () => {
  const request = { type: 1 as const, block: true, start: 7, length: 12, procId: 4321 };
  const body = encodePeerPath("lockFile", ["42", request]);
  assert.ok(body);
  assert.equal(body.length, 28);
  assert.deepEqual([...body.slice(0, 8)], [7, 1, 1, 0, 42, 0, 0, 0]);
  assert.deepEqual(decodePeerPath(body), { op: "lockFile", args: ["42", request] });
  assert.throws(() => decodePeerPath(body.slice(0, 27)), TypeError);
  assert.throws(() => encodePeerPath("lockFile", ["0", request]), TypeError);
  const query = { type: 0, start: 7, length: 12, procId: 4321 };
  const get = encodePeerPath("getLock", ["42", query]);
  assert.ok(get);
  assert.deepEqual(decodePeerPath(get), { op: "getLock", args: ["42", query] });
  get[2] = 1;
  assert.throws(() => decodePeerPath(get), TypeError);
});

test("a peer mapping claim names its handle and its guest page cache in 12 bytes", () => {
  const body = encodePeerPath("claimMapping", ["42", { cache: 7 }]);
  assert.ok(body);
  assert.deepEqual([...body], [9, 0, 0, 0, 42, 0, 0, 0, 7, 0, 0, 0]);
  assert.deepEqual(decodePeerPath(body), { op: "claimMapping", args: ["42", { cache: 7 }] });
  assert.deepEqual(decodePeerPath(encodePeerPath("claimMapping", ["4294967295", { cache: 0xffffffff }])!),
    { op: "claimMapping", args: ["4294967295", { cache: 0xffffffff }] });
  assert.throws(() => encodePeerPath("claimMapping", ["42", { cache: 7, mount: "0123456789abcdef0123456789abcdef-1" }]), TypeError,
    "a peer claim carries no mount name: the owner knows a bound mount by its grant");
  for (const args of [["42"], ["42", 7], ["42", {}], ["42", { cache: 0 }], ["42", { cache: 1.5 }], ["42", { cache: 2 ** 32 }],
    ["42", { cache: "7" }], ["0", { cache: 7 }], ["42", { cache: 7 }, 1]]) {
    assert.throws(() => encodePeerPath("claimMapping", args), TypeError, JSON.stringify(args));
  }
  for (const change of [(bytes: Uint8Array) => bytes.slice(0, 11), (bytes: Uint8Array) => Uint8Array.from([...bytes, 0]),
    (bytes: Uint8Array) => bytes.with(1, 1), (bytes: Uint8Array) => bytes.with(2, 1), (bytes: Uint8Array) => bytes.with(3, 1),
    (bytes: Uint8Array) => bytes.with(4, 0), (bytes: Uint8Array) => bytes.with(8, 0)]) {
    assert.throws(() => decodePeerPath(change(body)), TypeError);
  }
  const lock = encodePeerPath("lockFile", ["42", { type: 1, block: false, start: 0, length: 0, procId: 7 }])!;
  assert.throws(() => decodePeerPath(lock.with(0, 9)), TypeError);

  const first = newUnboundMountName(), second = newUnboundMountName();
  assert.notEqual(first, second);
  for (const name of [first, second]) assert.ok(isUnboundMountName(name), name);
  for (const value of [undefined, 1, "", "-1", "0123456789abcdef0123456789abcdef-0",
    "0123456789abcdef0123456789abcdef-01", "0123456789ABCDEF0123456789ABCDEF-1", "0123456789abcdef0123456789abcdef-1-1"]) {
    assert.equal(isUnboundMountName(value), false, JSON.stringify(value));
  }
});

test("a peer job submission, its reply and its records have one wire shape", () => {
  const job = parseJob(guestJob);
  const grant = parseMountGrant({ export: "fixtures", mode: "ro", job: "job-123", exporter: providerId,
    url: "https://provider.example/grant", token: "opaque", expiresAt: 1 });
  const id = parseJobId("job-123");
  assert.ok(job.ok && grant.ok && id.ok);
  const start = { kind: "guest", id: id.value, grant: "g".repeat(43), job: job.value, mountGrants: [grant.value] } as const;
  assert.deepEqual(parsePeerJobStart(encodePeerJobStart(start)), { ok: true, value: start });
  const text = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
  assert.equal(parsePeerJobStart(text({ ...start, grant: "short" })).ok, false);
  assert.equal(parsePeerJobStart(text({ ...start, extra: 1 })).ok, false);
  assert.equal(parsePeerJobStart(text({ ...start, kind: "process" })).ok, false);
  assert.deepEqual(parsePeerJobStart(text({ ...start, stdin: true })), { ok: true, value: { ...start, stdin: true } });
  assert.equal(parsePeerJobStart(text({ ...start, stdin: false })).ok, false);
  assert.equal(parsePeerJobStart(text({ ...start, stdin: true, job: { ...start.job, input: "one-shot" } })).ok, false);

  assert.deepEqual(parsePeerJobReply(encodePeerJobReply({ admitted: true })), { ok: true, value: { admitted: true } });
  const refused = { refused: { status: 429, name: "Busy", message: "This provider has 0 free cores", host: "worker" } };
  assert.deepEqual(parsePeerJobReply(encodePeerJobReply(refused)), { ok: true, value: refused });
  assert.equal(parsePeerJobReply(text({ refused: { ...refused.refused, status: 200 } })).ok, false);
  assert.equal(parsePeerJobReply(text({ admitted: false })).ok, false);

  const outcome = parseJobOutcome(doneOutcome);
  assert.ok(outcome.ok);
  const records = [
    { kind: "event", event: { type: "stopped" } },
    { kind: "output", stream: "stdout", data: Uint8Array.of(0xff, 0, 0xfe) },
    { kind: "output", stream: "stderr", data: new Uint8Array(0) },
    { kind: "outcome", outcome: outcome.value },
  ] as const;
  const encoded = encodePeerJobPieces(records.flatMap(peerJobPieces));
  const read = peerJobRecordReader();
  assert.deepEqual(read(encoded), { ok: true, value: records });
  assert.deepEqual(read(new Uint8Array(0)), { ok: true, value: [] });
  assert.equal(read(encoded.subarray(0, encoded.length - 1)).ok, false);
  assert.equal(read(Uint8Array.of(9, 0, 0, 0, 0)).ok, false);
  const jsonOutput = text({ type: "output", stream: "stdout", chunk: { base64: "AA==" } });
  const smuggled = new Uint8Array(5 + jsonOutput.length);
  smuggled[0] = 1;
  new DataView(smuggled.buffer).setUint32(1, jsonOutput.length, true);
  smuggled.set(jsonOutput, 5);
  assert.equal(read(smuggled).ok, false, "output is never a JSON event");
  assert.equal(peerOperation.job, 24);
  assert.equal(peerOperation.jobEvent, 25);
});

test("peer job stdin uses sequenced raw bulk frames, an empty EOF and named refusals", () => {
  const data = new Uint8Array(peerBulkBytes);
  data.set([0, 255, 13, 10]);
  const input = encodePeerJobInput({ sequence: 1, data });
  assert.equal(input.handle, peerJobControl.input);
  assert.deepEqual(parsePeerJobInput(input.handle, input.offset, input.body), { ok: true, value: { sequence: 1, data } });
  const eof = encodePeerJobInput({ sequence: 2, end: true });
  assert.equal(eof.handle, peerJobControl.endInput);
  assert.deepEqual(parsePeerJobInput(eof.handle, eof.offset, eof.body), { ok: true, value: { sequence: 2, end: true } });
  assert.equal(parsePeerJobInput(input.handle, 0n, data).ok, false);
  assert.equal(parsePeerJobInput(input.handle, 0x100000000n, data).ok, false);
  assert.equal(parsePeerJobInput(eof.handle, eof.offset, data).ok, false);
  assert.equal(parsePeerJobInput(input.handle, input.offset, eof.body).ok, false);
  const oversized = new Uint8Array(peerBulkBytes + 1);
  assert.throws(() => encodePeerJobInput({ sequence: 1, data: oversized }), { name: "InvalidJobInput" });
  assert.equal(parsePeerJobInput(input.handle, input.offset, oversized).ok, false);
  for (const name of [undefined, ...peerJobInputErrors]) {
    assert.deepEqual(parsePeerJobInputReply(encodePeerJobInputReply(name)), { ok: true, value: name });
  }
  assert.equal(parsePeerJobInputReply(Uint8Array.of(255)).ok, false);
});

test("piped stdin keeps a full window of small chunks unacknowledged and delivers every byte in order", async () => {
  const held: { input: Parameters<Parameters<typeof jobInputWriter>[3]>[0]; ack: () => void }[] = [];
  const writer = jobInputWriter(new AbortController().signal, 256 * 1024, 7, input => {
    const reply = Promise.withResolvers<void>();
    held.push({ input, ack: reply.resolve });
    return reply.promise;
  });
  const chunks = Array.from({ length: 64 }, (_, index) => new Uint8Array(64 * 1024).fill(index));
  let pulled = 0;
  const piped = pipeJobInput((async function* () {
    for (const chunk of chunks) {
      pulled++;
      yield chunk;
    }
  })(), writer);
  const unacknowledged = (from: number) => held.slice(from).reduce((sum, { input }) => sum + ("data" in input ? input.data.length : 0), 0);
  await turn();
  // Seven frames of one chunk each are in flight, and the writer holds the rest of the window for the next frame.
  assert.equal(held.length, 7);
  assert.equal(pulled, jobInputWindowBytes / (64 * 1024) + 1);
  let acknowledged = 0, most = 0;
  for (; ; acknowledged++) {
    await turn();
    most = Math.max(most, unacknowledged(acknowledged));
    if (acknowledged === held.length) break;
    held[acknowledged]!.ack();
  }
  await piped;
  // Once acknowledgements flow, at most the chunk the pipe is reading is missing from the window.
  assert.ok(most >= jobInputWindowBytes - 64 * 1024 && most <= jobInputWindowBytes, `${most} bytes unacknowledged`);
  assert.equal(held.at(-1)!.input.sequence, held.length);
  assert.ok("end" in held.at(-1)!.input);
  const delivered = Buffer.concat(held.flatMap(({ input }) => "data" in input ? [input.data] : []));
  assert.deepEqual(delivered, Buffer.concat(chunks));
  // Queued chunks shared frames instead of taking one each.
  assert.ok(held.length < chunks.length, `${held.length} frames`);
});

test("an outcome larger than one frame spans several job calls and is read whole", () => {
  const outcome = parseJobOutcome({ ...doneOutcome, stdout: "\u0001".repeat(400_000), stderr: "x".repeat(900_000) });
  assert.ok(outcome.ok);
  const pieces = peerJobPieces({ kind: "outcome", outcome: outcome.value });
  assert.ok(pieces.length > 2);
  const read = peerJobRecordReader();
  const bodies = pieces.map(piece => encodePeerJobPieces([piece]));
  assert.ok(bodies.every(body => body.byteLength <= peerBulkBytes));
  for (const body of bodies.slice(0, -1)) assert.deepEqual(read(body), { ok: true, value: [] });
  assert.deepEqual(read(bodies.at(-1)!), { ok: true, value: [{ kind: "outcome", outcome: outcome.value }] });
  const readWithoutPrefix = peerJobRecordReader();
  assert.equal(readWithoutPrefix(bodies.at(-1)!).ok, false, "the last piece alone is not an outcome");
  assert.equal(readWithoutPrefix(Uint8Array.of(5, 0, 0, 0, 0)).ok, false, "an empty leading piece is refused");
});


test("filesystem replies accept ordinary wide directories within their byte budget", () => {
  const entries = Array.from({ length: 2000 }, (_, index) => ({ name: `file-${index}`, type: "file", ino: index + 1, dev: 1 }));
  const text = JSON.stringify({ result: entries });
  const bytes = Buffer.from(text);
  assert.ok(bytes.byteLength < peerBulkBytes);
  assert.equal(decodeJsonText(text).ok, false, "control documents retain their existing node limit");
  const decoded = parsePeerFilesystemReply(bytes);
  assert.ok(decoded.ok);
  assert.deepEqual(decoded.value.result, entries);
  for (const invalid of ['{"result":0,"result":1}', '{"result":9007199254740993}', '[]']) {
    assert.equal(parsePeerFilesystemReply(Buffer.from(invalid)).ok, false);
  }
  assert.equal(parsePeerFilesystemReply(Buffer.from([0xff])).ok, false);
  assert.equal(parsePeerFilesystemReply(Buffer.from("\uFEFF{\"result\":null}")).ok, false);
});
