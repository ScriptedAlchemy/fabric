import assert from "node:assert/strict";
import { Duplex, duplexPair } from "node:stream";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { encodePeerHeader, peerOperation } from "@fabric/contract/peer";
import type { PeerHeader } from "@fabric/contract/peer";
import { PeerFrames } from "../src/frames.ts";

const keepaliveMs = 30;
const silent = () => new Duplex({ read() {}, write(_chunk, _encoding, done) { done(); } });
const answer = async () => ({});

test("a session in use closes after its peer sends nothing for three keepalive intervals", async () => {
  const frames = new PeerFrames(silent(), true, answer, () => {}, keepaliveMs);
  const release = frames.retain();
  await new Promise(resolve => frames.signal.addEventListener("abort", resolve, { once: true }));
  assert.match(String(frames.signal.reason), /sent nothing/);
  release();
});

test("a session whose peer answers its pings stays open while in use with no other traffic", async t => {
  const [left, right] = duplexPair();
  const local = new PeerFrames(left, true, answer, () => {}, keepaliveMs);
  const remote = new PeerFrames(right, false, answer, () => {}, keepaliveMs);
  t.after(() => { local.close(); remote.close(); });
  const release = local.retain();
  await delay(keepaliveMs * 8);
  assert.equal(local.signal.aborted, false, String(local.signal.reason));
  assert.equal(remote.signal.aborted, false);
  release();
});

test("an idle session is not pinged and does not close", async t => {
  const frames = new PeerFrames(silent(), true, answer, () => {}, keepaliveMs);
  t.after(() => frames.close());
  await delay(keepaliveMs * 5);
  assert.equal(frames.signal.aborted, false);
});

test("a call its caller abandoned keeps its credit but not the session in use", async t => {
  const frames = new PeerFrames(silent(), true, answer, () => {}, 60_000);
  t.after(() => frames.close());
  const caller = new AbortController();
  const call = frames.exchange({ operation: peerOperation.job, stream: frames.newStream() }, caller.signal);
  assert.equal(frames.idle, false);
  caller.abort(new Error("gave up"));
  await assert.rejects(call, /gave up/);
  assert.equal(frames.idle, true);
});

function header(fields: Partial<PeerHeader> & Pick<PeerHeader, "sequence" | "request" | "stream" | "operation" | "direction" | "length">) {
  return Buffer.from(encodePeerHeader({ handle: 0, offset: 0n, requested: 0, error: 0, serviceNs: 0n, readNs: 0n, verifyNs: 0n,
    tag: new Uint8Array(16), ...fields }));
}

test("a frame body still arriving keeps a session open past the keepalive limit", async t => {
  const [left, right] = duplexPair();
  const received = Promise.withResolvers<Buffer>();
  const frames = new PeerFrames(left, true, async (_frame, body) => { received.resolve(body); return {}; }, () => {}, keepaliveMs);
  t.after(() => frames.close());
  const release = frames.retain();
  const body = Buffer.alloc(16, 7);
  right.write(header({ sequence: 1n, request: 1n, stream: 0x80000001, operation: peerOperation.job, direction: 0, length: body.length }));
  // One byte at a time, spread over well past three keepalive intervals.
  for (const byte of body) {
    await delay(keepaliveMs / 2);
    assert.equal(frames.signal.aborted, false, String(frames.signal.reason));
    right.write(Buffer.of(byte));
  }
  assert.deepEqual(await received.promise, body);
  release();
});

test("aborting a call whose reply was read in the same turn leaves nothing abandoned", async t => {
  const [left, right] = duplexPair();
  const caller = new AbortController();
  // The peer's own call arrives ahead of the reply, and its handler aborts the call the reply settles.
  const frames = new PeerFrames(left, true, async () => { caller.abort(new Error("late abort")); return {}; }, () => {}, 60_000);
  t.after(() => frames.close());
  const sent = new Promise<Buffer>(resolve => right.once("data", resolve));
  const call = frames.exchange({ operation: peerOperation.job, stream: frames.newStream() }, caller.signal);
  const ours = await sent;
  const stream = ours.readUInt32LE(48);
  right.write(Buffer.concat([
    header({ sequence: 1n, request: 1n, stream: 0x80000001, operation: peerOperation.jobEvent, direction: 0, length: 0 }),
    header({ sequence: 2n, request: 1n, stream, operation: peerOperation.job, direction: 1, length: 0 }),
  ]));
  await call.catch(() => {});
  await delay(10);
  assert.equal(frames.idle, true);
});

test("aborting after the reply releases credit leaves the session idle", async t => {
  const [left, right] = duplexPair();
  const caller = new AbortController();
  const remote = new PeerFrames(right, false, answer);
  const local = new PeerFrames(left, true, answer, () => {
    if (local.idle) caller.abort();
  });
  t.after(() => { local.close(); remote.close(); });
  await local.exchange({ operation: peerOperation.job, stream: local.newStream() }, caller.signal);
  assert.equal(caller.signal.aborted, true);
  assert.equal(local.idle, true);
});
