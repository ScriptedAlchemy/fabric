import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { PassThrough } from "node:stream";
import test from "node:test";
import { mainModule } from "../src/build-dir.ts";
import { parseCudaGrant, shellDispatch } from "../src/environment-dispatch.ts";
import { UsageError } from "../src/usage.ts";

const imageId = `sha256:${"a".repeat(64)}`;
const cuda = { workspace: "train", image: `registry.local:5000/lab/cuda@${imageId}` };

function children(t) {
  const spawned = [];
  const hook = t.mock.method(childProcess, "spawn", (file, args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.signals = [];
    child.exit = (code, signal = null) => {
      child.stdout.end();
      child.stderr.end();
      setImmediate(() => child.emit("close", code, signal));
    };
    child.kill = signal => {
      child.signals.push(signal);
      child.exit(null, signal);
      return true;
    };
    spawned.push({ file, args, options, child });
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => {
    hook.mock.restore();
    syncBuiltinESMExports();
  });
  return spawned;
}

function request(value) {
  return Buffer.concat([Buffer.of(0x1e), Buffer.from(JSON.stringify(value)), Buffer.of(0x0a)]);
}

function decode(frames) {
  return frames.map(frame => {
    assert.equal(frame.readUInt32BE(1), frame.length - 5);
    return { kind: frame[0], id: frame.readUInt32BE(5), bytes: frame.subarray(9) };
  });
}

function recorder() {
  const frames = [];
  return { frames, send: frame => { frames.push(Buffer.from(frame)); } };
}

async function until(predicate) {
  for (let turn = 0; !predicate(); turn++) {
    if (turn === 10_000) throw new Error("The condition did not hold after 10,000 event loop turns.");
    await new Promise(resolve => setImmediate(resolve));
  }
}

test("a request split across writes runs env check without parsing guest arguments as flags", async t => {
  const spawned = children(t);
  const { frames, send } = recorder();
  const dispatch = shellDispatch("dev", send, new AbortController().signal);
  const bytes = Buffer.concat([Buffer.from("before "), request({ id: 7, terms: ["arm", "host=linux"], argv: ["--on", "x", "--", "$HOME"] }), Buffer.from("after")]);
  const passed = [dispatch.stderr(bytes.subarray(0, 12)), dispatch.stderr(bytes.subarray(12, 40)), dispatch.stderr(bytes.subarray(40))];
  assert.equal(Buffer.concat(passed).toString(), "before after");
  assert.equal(spawned.length, 1);
  const [{ file, args, options, child }] = spawned;
  assert.equal(file, process.execPath);
  assert.deepEqual(args, [mainModule, "env", "check", "dev", "--requires", "arm64,host=linux", "--", "--on", "x", "--", "$HOME"]);
  assert.equal(options.shell, undefined);
  child.stdout.write("out");
  child.stderr.write("err");
  child.exit(3);
  await dispatch.settled();
  const decoded = decode(frames);
  assert.deepEqual(decoded.map(({ kind, id }) => [kind, id]).sort(), [[3, 7], [4, 7], [5, 7]]);
  assert.equal(decoded.find(frame => frame.kind === 3).bytes.toString(), "out");
  assert.equal(decoded.find(frame => frame.kind === 4).bytes.toString(), "err");
  assert.deepEqual([...decoded.at(-1).bytes], [3]);
});

test("refused requests answer their own id with exit 2 and start nothing", async t => {
  const spawned = children(t);
  const { frames, send } = recorder();
  const dispatch = shellDispatch("dev", send, new AbortController().signal);
  for (const [id, terms, argv] of [[1, [], ["true"]], [2, ["macos"], ["true"]], [3, ["wasm"], ["true"]], [4, ["arm"], []], [5, ["bogus"], ["x"]]]) {
    assert.equal(dispatch.stderr(request({ id, terms, argv })).length, 0);
  }
  assert.equal(dispatch.stderr(request({ id: 6, terms: ["arm"], argv: ["x"], mounts: ["/"] })).length, 0);
  await until(() => frames.length === 12);
  assert.equal(spawned.length, 0);
  const decoded = decode(frames);
  for (let id = 1; id <= 6; id++) {
    const [message, exit] = decoded.filter(frame => frame.id === id);
    assert.equal(message.kind, 4);
    assert.match(message.bytes.toString(), /^fabric: .+\n$/);
    assert.deepEqual([exit.kind, ...exit.bytes], [5, 2]);
  }
});

test("CUDA grants require a workspace and an immutable image reference", () => {
  assert.deepEqual(parseCudaGrant(cuda), cuda);
  assert.deepEqual(parseCudaGrant({ ...cuda, image: imageId }), { ...cuda, image: imageId });
  for (const value of [undefined, null, [], {}, { image: cuda.image }, { workspace: cuda.workspace },
    { ...cuda, workspace: "../train" }, { ...cuda, extra: true }]) {
    assert.throws(() => parseCudaGrant(value), UsageError);
  }
  for (const image of ["registry.local/lab/train:latest", imageId.slice(0, -1), imageId.replace(/a$/, "g"),
    `--privileged@${imageId}`, `@${imageId}`, `repo with spaces@${imageId}`, `${cuda.image}\n`]) {
    assert.throws(() => parseCudaGrant({ ...cuda, image }), UsageError);
  }
});

test("CUDA requests without a grant are refused without starting a child", async t => {
  const spawned = children(t);
  const { frames, send } = recorder();
  const dispatch = shellDispatch("dev", send, new AbortController().signal);
  dispatch.stderr(request({ id: 1, terms: ["cuda"], argv: ["python3", "train.py"] }));
  await until(() => frames.length === 2);
  assert.equal(spawned.length, 0);
  const [message, exit] = decode(frames);
  assert.deepEqual([message.kind, message.id, exit.kind, exit.id, ...exit.bytes], [4, 1, 5, 1, 2]);
  assert.match(message.bytes.toString(), /no CUDA grant/);
});

test("CUDA uses the granted workspace and image and keeps guest arguments after the separator", async t => {
  const spawned = children(t);
  const { frames, send } = recorder();
  const dispatch = shellDispatch("dev", send, new AbortController().signal, parseCudaGrant(cuda));
  const argv = ["python3", "--privileged", "--image", "other", "--workspace", "other", "--", "$HOME"];
  dispatch.stderr(request({ id: 1, terms: ["cuda", "arm"], argv }));
  dispatch.stderr(request({ id: 2, terms: ["cuda,linux"], argv }));
  dispatch.stderr(request({ id: 3, terms: ["cuda"], argv, workspace: "other", image: "other" }));
  assert.equal(spawned.length, 0);

  dispatch.stderr(request({ id: 4, terms: ["cuda"], argv }));
  assert.equal(spawned.length, 1);
  const [{ file, args, options, child }] = spawned;
  assert.equal(file, process.execPath);
  assert.deepEqual(args, [mainModule, "on", "cuda", "--workspace", cuda.workspace, "--image", cuda.image, "--", ...argv]);
  assert.equal(options.shell, undefined);
  dispatch.stderr(request({ id: 4, cancel: true }));
  assert.deepEqual(child.signals, ["SIGTERM"]);
  await dispatch.settled();
  assert.deepEqual(decode(frames).filter(frame => frame.kind === 5).map(frame => [frame.id, ...frame.bytes]),
    [[1, 2], [2, 2], [3, 2], [4, 128 + 15]]);

  dispatch.stderr(request({ id: 5, terms: ["arm"], argv: ["true"] }));
  assert.deepEqual(spawned[1].args, [mainModule, "env", "check", "dev", "--requires", "arm64", "--", "true"]);
  spawned[1].child.exit(0);
  await dispatch.settled();
});

test("ids must increase, oversized and malformed requests are dropped with a bounded diagnostic", async t => {
  const spawned = children(t);
  const { frames, send } = recorder();
  const dispatch = shellDispatch("dev", send, new AbortController().signal);
  dispatch.stderr(request({ id: 10, terms: ["arm"], argv: ["true"] }));
  spawned[0].child.exit(0);
  await dispatch.settled();
  assert.match(dispatch.stderr(request({ id: 10, terms: ["arm"], argv: ["true"] })).toString(), /does not follow 10/);
  assert.match(dispatch.stderr(request({ id: 0, terms: ["arm"], argv: ["true"] })).toString(), /valid id/);
  assert.match(dispatch.stderr(request({ id: 2 ** 32, terms: ["arm"], argv: ["true"] })).toString(), /valid id/);
  assert.match(dispatch.stderr(Buffer.from("\x1enot json\n")).toString(), /not JSON/);
  const huge = request({ id: 11, terms: ["arm"], argv: ["x".repeat(70000)] });
  assert.match(Buffer.concat([dispatch.stderr(huge.subarray(0, 30000)), dispatch.stderr(huge.subarray(30000))]).toString(), /over 64 KiB/);
  const long = dispatch.stderr(request({ id: 12, terms: ["y".repeat(60000)], argv: ["x"] }));
  assert.equal(long.length, 0);
  await until(() => frames.length === 3);
  assert.ok(decode(frames)[1].bytes.length <= 516);
  assert.equal(spawned.length, 1);
});

test("one command at a time, cancel stops only the active id", async t => {
  const spawned = children(t);
  const { frames, send } = recorder();
  const dispatch = shellDispatch("dev", send, new AbortController().signal);
  dispatch.stderr(request({ id: 1, terms: ["arm"], argv: ["sleep", "9"] }));
  dispatch.stderr(request({ id: 4, terms: ["arm"], argv: ["true"] }));
  dispatch.stderr(request({ id: 3, cancel: true }));
  assert.equal(spawned.length, 1);
  assert.deepEqual(spawned[0].child.signals, []);
  dispatch.stderr(request({ id: 1, cancel: true }));
  assert.deepEqual(spawned[0].child.signals, ["SIGTERM"]);
  await dispatch.settled();
  const decoded = decode(frames);
  assert.match(decoded.find(frame => frame.id === 4 && frame.kind === 4).bytes.toString(), /command 1 is still running/);
  assert.deepEqual([...decoded.find(frame => frame.id === 1 && frame.kind === 5).bytes], [128 + 15]);
});

test("output waits for each send and splits at the frame limit", async t => {
  const spawned = children(t);
  const sent = [];
  let release;
  const dispatch = shellDispatch("dev", frame => {
    sent.push(Buffer.from(frame));
    return new Promise(resolve => { release = resolve; });
  }, new AbortController().signal);
  dispatch.stderr(request({ id: 1, terms: ["arm"], argv: ["cat"] }));
  const { child } = spawned[0];
  child.stdout.write(Buffer.alloc(65532 + 10, 1));
  await until(() => sent.length === 1);
  child.stdout.write(Buffer.alloc(5, 2));
  child.exit(0);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent.length, 1);
  while (sent.length < 4 || !decode(sent).some(frame => frame.kind === 5)) {
    const count = sent.length;
    release();
    await until(() => sent.length > count);
  }
  release();
  await dispatch.settled();
  const decoded = decode(sent);
  assert.deepEqual(decoded.map(frame => [frame.kind, frame.bytes.length]), [[3, 65532], [3, 10], [3, 5], [5, 1]]);
  assert.deepEqual(Buffer.concat(decoded.slice(0, 3).map(frame => frame.bytes)),
    Buffer.concat([Buffer.alloc(65532 + 10, 1), Buffer.alloc(5, 2)]));
});

test("aborting the shell stops the child, sends nothing more and ignores later requests", async t => {
  const spawned = children(t);
  const { frames, send } = recorder();
  const controller = new AbortController();
  const dispatch = shellDispatch("dev", send, controller.signal, parseCudaGrant(cuda));
  dispatch.stderr(request({ id: 1, terms: ["cuda"], argv: ["sleep", "9"] }));
  controller.abort();
  assert.deepEqual(spawned[0].child.signals, ["SIGTERM"]);
  await dispatch.settled();
  dispatch.stderr(request({ id: 2, terms: ["arm"], argv: ["true"] }));
  assert.equal(spawned.length, 1);
  assert.equal(frames.length, 0);
});
