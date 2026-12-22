import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { encodeSpanPeerOpen, parseSpanControl, parseSpanJob, parseSpanPeerOpen, SpanFrameReader, spanControlBytes,
  spanDataBytes, spanDataHeaderBytes, spanFrameParts, spanWire, spanWirePath } from "../src/span.ts";

const parse = (frame: object) => parseSpanControl(Buffer.from(JSON.stringify(frame)));
const process = "00112233-4455-6677-8899-aabbccddeeff";
const root = "fedcba98-7654-3210-0123-456789abcdef";
const spawn = { t: "spawn", id: process, root, path: "cat", argv: ["cat"], cwd: "/", env: [], stdin: "null-device" };
const { root: _, ...rootSpawn } = spawn;
const stats = { t: "stats", id: process, userMs: 4, systemMs: 2, elapsedMs: 8, maxRssKiB: 64 };

test("Span link and terminal documents identify the roster and distinguish lost execution from pre-exec refusal", () => {
  const owner = "SHA256:" + "a".repeat(64);
  const peer = "SHA256:" + "b".repeat(64);
  const jobs = [{ provider: owner, job: root }, { provider: peer, job: process }];
  const roster = { jobs, agentBytes: 16, wire: spanWire };
  assert.deepEqual(parseSpanJob(roster), { ok: true, value: roster });
  assert.equal(parseSpanJob({ ...roster, jobs: [jobs[0], { provider: peer, job: root }] }).ok, false);
  assert.equal(parseSpanJob({ ...roster, address: "127.0.0.1" }).ok, false);
  // One member relays nothing, so it keeps working with a provider from before the format had a number.
  const alone = { jobs: jobs.slice(0, 1), agentBytes: 16 };
  assert.deepEqual(parseSpanJob(alone), { ok: true, value: alone });
  for (const skewed of [{ jobs, agentBytes: 16 }, { ...roster, wire: spanWire + 1, later: true }, { ...alone, wire: spanWire }]) {
    const parsed = parseSpanJob(skewed);
    assert.equal(parsed.ok, false);
    assert.equal(!parsed.ok && parsed.error.path, spanWirePath);
  }
  const open = { owner, origin: root, target: process };
  const validated = parseSpanPeerOpen(Buffer.from(JSON.stringify(open)));
  assert.deepEqual(parseSpanPeerOpen(encodeSpanPeerOpen(validated)), open);
  assert.throws(() => parseSpanPeerOpen(Buffer.from(JSON.stringify({ ...open, owner: "invalid" }))), /jobs or owner/);
  for (const terminal of [{ status: 0 }, { error: "exec refused", neverStarted: true }, { signal: 9, lost: true }]) {
    const frame = { t: "exit", id: process, ...terminal };
    assert.deepEqual(parse(frame), frame);
  }
  for (const loss of [{ provider: peer }, { provider: peer, error: "link timed out" }]) {
    const frame = { t: "member-lost", ...loss };
    assert.deepEqual(parse(frame), frame);
  }
  for (const loss of [{}, { provider: "beta" }, { provider: peer, error: "" }, { provider: peer, id: process }]) {
    assert.throws(() => parse({ t: "member-lost", ...loss }), /Invalid span frame/);
  }
  for (const terminal of [{ status: 0, neverStarted: true }, { error: "lost", lost: true }, { signal: 15, lost: true }]) {
    assert.throws(() => parse({ t: "exit", id: process, ...terminal }), /Invalid span frame/);
  }
});

test("span parses strict stream controls and preserves spawn credentials", () => {
  for (const frame of [
    { t: "credit", id: process, fd: 0, bytes: 1 },
    { t: "credit", id: process, fd: 2, bytes: 0x7fffffff },
    { t: "closed", id: process, fd: 1 },
    stats,
    { ...rootSpawn, supervise: true, cwd: "", env: ["PATH=/bin"] },
    { ...rootSpawn, supervise: true, stdin: "stream" }, { ...spawn, stdin: "eof-pipe" },
    { ...spawn, uid: 0, gid: 0xffffffff, groups: [10, 0xffffffff], umask: 0o777,
      rlimits: [{ resource: 15, soft: 0, hard: null }, { resource: 0, soft: 0, hard: Number.MAX_SAFE_INTEGER }] },
    { ...spawn, uid: 0, gid: 0, groups: [], umask: 0, rlimits: [] },
    { ...spawn, target: "fleet-b" }, { ...spawn, target: "b", stdin: "eof-pipe", uid: 1000 },
    { t: "capacity", remote: 0, running: 0, routed: 0, members: [] },
    { t: "capacity", remote: 40, running: 3, routed: 9, members: ["fleet-b", "fleet-c", "fleet-b"] },
    { t: "capacity", remote: 63, running: 0, routed: 0, members: Array.from({ length: 63 }, (_, index) => `m${index}`) },
  ]) assert.deepEqual(parse(frame), frame);
  for (const frame of [
    { t: "credit", id: "", fd: 0, bytes: 1 },
    { t: "credit", id: process, fd: 3, bytes: 1 },
    { t: "credit", id: process, fd: 0, bytes: 0 },
    { t: "credit", id: process, fd: 1, bytes: 1.25 },
    { t: "credit", id: process, fd: 0, bytes: 0x80000000 },
    { t: "closed", id: process, fd: 0 },
    { t: "closed", id: process, fd: 2, bytes: 1 },
    { ...stats, elapsedMs: undefined }, { ...stats, elapsedMs: -1 }, { ...stats, elapsedMs: "8" },
    { ...spawn, cwd: "" }, { ...rootSpawn, supervise: true, cwd: "relative" },
    rootSpawn, { ...spawn, root: "" }, { ...spawn, root: null }, { ...spawn, supervise: true },
    { ...spawn, stdin: "stream" }, { ...spawn, stdin: null }, { ...spawn, stdin: undefined },
    { ...rootSpawn, supervise: true, stdin: "eof-pipe" },
    { ...spawn, uid: null }, { ...spawn, gid: 0x100000000 },
    { ...spawn, groups: Array(65).fill(0) }, { ...spawn, groups: [-1] }, { ...spawn, umask: 0o1000 },
    { ...spawn, rlimits: [{ resource: 16, soft: 0, hard: 1 }] },
    { ...spawn, rlimits: [{ resource: 0, soft: 0, hard: 1 }, { resource: 0, soft: 0, hard: 2 }] },
    { ...spawn, rlimits: [{ resource: 0, soft: 0 }] },
    { ...spawn, rlimits: [{ resource: 0, soft: -1, hard: 1 }] },
    { ...spawn, rlimits: [{ resource: 0, soft: 0, hard: 1, extra: 0 }] },
    { ...spawn, rlimits: [{ resource: 0, soft: 0, hard: Number.MAX_SAFE_INTEGER + 1 }] },
    // A pin names one member. A root command runs in the origin and has none.
    { ...spawn, target: "" }, { ...spawn, target: null }, { ...spawn, target: 7 }, { ...spawn, target: ["b"] }, { ...spawn, target: "b\0" },
    { ...rootSpawn, supervise: true, target: "b" },
    { t: "capacity", remote: 1, running: 0, routed: 0 },
    { t: "capacity", remote: 1, running: 0, routed: 0, members: "b" }, { t: "capacity", remote: 1, running: 0, routed: 0, members: [""] },
    { t: "capacity", remote: 1, running: 0, routed: 0, members: [7] }, { t: "capacity", remote: 1, running: 0, routed: 0, members: [null] },
    { t: "capacity", remote: 64, running: 0, routed: 0, members: Array.from({ length: 64 }, (_, index) => `m${index}`) },
  ]) assert.throws(() => parse(frame), /Invalid span frame/);
});

// The vectors in native/span/testdata/load-frames.json are read by native/span/frame_test.go too. Both codecs accept the
// same lines and refuse the same lines: an integer field takes any spelling of an integer from 0 to 2^53-1, and a repeated
// field is refused wherever it is.
test("span control integers read as the native codec reads them", async () => {
  const { readFile } = await import("node:fs/promises");
  const { decodeJsonText } = await import("../src/validation.ts");
  const decoded = decodeJsonText(await readFile(new URL("../../../native/span/testdata/load-frames.json", import.meta.url), "utf8"));
  assert.ok(decoded.ok);
  const vectors = decoded.value as { line: string; accept: boolean; frame?: object; why?: string }[];
  assert.ok(vectors.length >= 50);
  for (const { line, accept, frame, why } of vectors) {
    if (accept) assert.deepEqual(parseSpanControl(Buffer.from(line)), frame, line);
    else assert.throws(() => parseSpanControl(Buffer.from(line)), /Invalid (span frame|strict JSON)/, `${line} (${why})`);
  }
});

test("span data frames carry the same bytes across fragmented and coalesced reads", () => {
  const data = Buffer.from(Array.from({ length: 256 }, (_, byte) => byte));
  const input = { t: "in", id: process, data } as const;
  const stdout = { t: "out", id: root, fd: 1, data } as const;
  const stderr = { t: "out", id: process, fd: 2, data } as const;
  const end = { t: "in-end", id: process } as const;
  const parts = spanFrameParts(input);
  assert.equal(parts[0]!.length, spanDataHeaderBytes);
  assert.equal(Buffer.from(parts[0]!).toString("hex"), "00000001000000112233445566778899aabbccddeeff");
  assert.equal(parts[1], data);
  const wire = Buffer.concat([input, stdout, stderr, end].flatMap(spanFrameParts));
  for (const split of [1, 5, 6, spanDataHeaderBytes, 300, wire.length]) {
    const frames: unknown[] = [];
    const reader = new SpanFrameReader();
    for (let at = 0; at < wire.length; at += split) reader.push(wire.subarray(at, at + split), frame => {
      frames.push("data" in frame ? { ...frame, data: Buffer.from(frame.data) } : frame);
    });
    reader.finish();
    assert.deepEqual(frames, [input, stdout, stderr, end]);
  }
  const reader = new SpanFrameReader();
  reader.push(wire, frame => {
    if ("data" in frame) assert.equal(frame.data.buffer, wire.buffer);
  });
  reader.finish();
});

test("span enforces distinct control and data limits and rejects incomplete frames", () => {
  const data = new Uint8Array(spanDataBytes);
  const frame = { t: "out", id: root, fd: 2, data } as const;
  const reader = new SpanFrameReader();
  const encoded = Buffer.concat(spanFrameParts(frame));
  reader.push(encoded, decoded => {
    assert.ok("data" in decoded && decoded.data.length === spanDataBytes);
  });
  reader.finish();
  assert.throws(() => spanFrameParts({ ...frame, data: new Uint8Array(spanDataBytes + 1) }), /Invalid span data frame/);
  assert.throws(() => spanFrameParts({ ...frame, id: "p" }), /Invalid span data frame/);
  assert.throws(() => spanFrameParts({ ...frame, data: new Uint8Array(0) }), /Invalid span data frame/);
  for (const prefix of [Buffer.of(0, 3, 1, 0, 0, 0), Buffer.of(0, 1, 0, 0, 0, 0), Buffer.of(0, 1, 1, 0, 1, 0)]) {
    assert.throws(() => new SpanFrameReader().push(prefix, () => assert.fail()), /Invalid span data frame header/);
  }
  for (const size of [1, spanDataHeaderBytes - 1, encoded.length - 1]) {
    const cut = new SpanFrameReader();
    cut.push(encoded.subarray(0, size), () => assert.fail());
    assert.throws(() => cut.finish(), /ended mid-frame/);
  }
  const end = { t: "in-end", id: process };
  const line = JSON.stringify(end);
  assert.deepEqual(parseSpanControl(Buffer.from(line.padEnd(spanControlBytes - 1))), end);
  assert.throws(() => parseSpanControl(Buffer.from(line.padEnd(spanControlBytes))), /including newline/);
  assert.throws(() => parse({ t: "out", id: process, fd: 1, data: "aGk=" }), /Invalid span frame/);
});
