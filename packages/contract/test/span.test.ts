import assert from "node:assert/strict";
import test from "node:test";
import { parseSpanFrame, spanDataBytes, spanFrameBytes } from "../src/span.ts";

const parse = (frame: object) => parseSpanFrame(Buffer.from(JSON.stringify(frame)));
const spawn = { t: "spawn", id: "p", root: "r", path: "cat", argv: ["cat"], cwd: "/", env: [], stdin: "null-device" };
const { root: _, ...rootSpawn } = spawn;

test("span parses strict stream controls and preserves spawn credentials", () => {
  for (const frame of [
    { t: "credit", id: "p", fd: 0, bytes: 1 },
    { t: "credit", id: "p", fd: 2, bytes: 0x7fffffff },
    { t: "closed", id: "p", fd: 1 },
    { ...rootSpawn, supervise: true, cwd: "", env: ["PATH=/bin"] },
    { ...rootSpawn, supervise: true, stdin: "stream" }, { ...spawn, stdin: "eof-pipe" },
    { ...spawn, uid: 0, gid: 0xffffffff, groups: [10, 0xffffffff], umask: 0o777,
      rlimits: [{ resource: 15, soft: 0, hard: null }, { resource: 0, soft: 0, hard: Number.MAX_SAFE_INTEGER }] },
    { ...spawn, uid: 0, gid: 0, groups: [], umask: 0, rlimits: [] },
  ]) assert.deepEqual(parse(frame), frame);
  for (const frame of [
    { t: "credit", id: "", fd: 0, bytes: 1 },
    { t: "credit", id: "p", fd: 3, bytes: 1 },
    { t: "credit", id: "p", fd: 0, bytes: 0 },
    { t: "credit", id: "p", fd: 1, bytes: 1.25 },
    { t: "credit", id: "p", fd: 0, bytes: 0x80000000 },
    { t: "closed", id: "p", fd: 0 },
    { t: "closed", id: "p", fd: 2, bytes: 1 },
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
  ]) assert.throws(() => parse(frame), /Invalid span frame/);
});

test("span bounds decoded data and counts the newline in the frame limit", () => {
  const data = Buffer.alloc(spanDataBytes).toString("base64");
  const oversized = Buffer.alloc(spanDataBytes + 1).toString("base64");
  for (const template of [{ t: "out", id: "p", fd: 2 }, { t: "in", id: "p" }]) {
    const frame = { ...template, data };
    assert.deepEqual(parse(frame), frame);
    assert.throws(() => parse({ ...template, data: oversized }), /Invalid span frame/);
  }
  const line = JSON.stringify({ t: "in-end", id: "p" });
  assert.deepEqual(parseSpanFrame(Buffer.from(line.padEnd(spanFrameBytes - 1))), { t: "in-end", id: "p" });
  assert.throws(() => parseSpanFrame(Buffer.from(line.padEnd(spanFrameBytes))), /including newline/);
});
