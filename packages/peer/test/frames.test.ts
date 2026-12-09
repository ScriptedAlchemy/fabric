import assert from "node:assert/strict";
import { Duplex, duplexPair } from "node:stream";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { peerOperation } from "@fabric/contract/peer";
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
