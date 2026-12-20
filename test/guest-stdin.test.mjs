import "./private-home.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { buffer } from "node:stream/consumers";
import test from "node:test";
import { PeerJobClient } from "@fabric/client/peer-jobs";
import { encodePeerJobStart, jobInputWindowBytes, parsePeerJobInputReply, parsePeerJobReply, peerBulkBytes, peerJobControl, peerJobRecordReader, peerOperation } from "@fabric/contract/peer";
import { PeerSessions } from "@fabric/peer";
import { providerIdentity } from "@fabric/provider/provider-identity";
import { checkNative } from "../packages/cli/src/local.ts";
import { mainModule as bin } from "../packages/cli/src/build-dir.ts";
import { startLoopbackFleet } from "../packages/cli/src/loopback-fleet.ts";
import { discoverMembership } from "../packages/cli/src/enrollment.ts";
import { unixSocketUnavailable } from "../packages/cli/test/support/unix-socket.ts";
import { needsFederationBuild } from "./built-checkout.mjs";
import { exitLineJob } from "./job-receipt.mjs";

const built = unixSocketUnavailable || needsFederationBuild;
const native = await checkNative();
const input = Buffer.of(97, 0, 98, 10, 13, 255);

async function fixture(t) {
  const fabric = await startLoopbackFleet(t.signal);
  t.after(() => fabric[Symbol.asyncDispose]());
  await fabric.join("fleet-2");
  const { registry, client } = await discoverMembership(fabric.home);
  const member = registry.list().find(view => view.capabilities.name === "fleet-2");
  assert.equal(member?.state, "ready");
  const target = registry.target(member.capabilities.id);
  assert.ok(target);
  const grant = await client.grant(target.id, "guest-jobs", t.signal);
  const key = await providerIdentity(fabric.home);
  const jobs = new PeerJobClient({ key });
  t.after(() => jobs.close());
  return { target, key, grant, jobs, home: fabric.home };
}

function submission(target, grant, backend, command, args = [], stdin = true) {
  return { kind: "guest", id: randomUUID(), grant, mountGrants: [], ...(stdin && { stdin: true }),
    job: { isolation: "guest", backend, where: { kind: "provider", id: target.id }, command, args, cpus: 1, memoryMiB: 128 } };
}

function submit(jobs, target, start, signal, onEvent) {
  const writer = Promise.withResolvers();
  const ended = jobs.submit(target, start, { signal, onEvent, onStdin: writer.resolve });
  const ready = Promise.race([writer.promise, ended.then(result => {
    assert.fail(`Job ended before stdin was available: ${JSON.stringify(result)}`);
  })]);
  return { ready, ended };
}

for (const backend of ["wasm", "native-vm"]) {
  const skip = built || (backend === "native-vm" && !native.available ? native.reason : false);
  test(`${backend} peer stdin preserves 8 MiB, reaches EOF and closes pending input on exit`, { skip, timeout: 120_000 }, async t => {
    const { jobs, target, grant } = await fixture(t);
    const payload = randomBytes(8 * peerBulkBytes);
    const expected = createHash("sha256").update(payload).digest("hex");
    const hash = createHash("sha256");
    const cat = submit(jobs, target, submission(target, grant, backend, "cat"), t.signal, event => {
      if (event.type === "output" && event.stream === "stdout") hash.update(event.data);
    });
    const writer = await cat.ready;
    for (let at = 0; at < payload.length - jobInputWindowBytes; at += jobInputWindowBytes) {
      await writer.write(payload.subarray(at, at + jobInputWindowBytes));
    }
    const last = payload.subarray(payload.length - jobInputWindowBytes);
    const one = writer.write(last.subarray(0, last.length / 2));
    const two = writer.write(last.subarray(last.length / 2));
    const eof = writer.end();
    await Promise.all([one, two, eof]);
    await assert.rejects(writer.write(input), { name: "JobStdinClosed" });
    const catResult = await cat.ended;
    assert.equal(catResult.outcome?.exitCode, 0, JSON.stringify(catResult).slice(0, 1000));
    assert.equal(hash.digest("hex"), expected);
    t.diagnostic(`8 MiB SHA-256 ${expected}`);

    const first = [];
    const head = submit(jobs, target, submission(target, grant, backend, "head", ["-c", "1"]), t.signal, event => {
      if (event.type === "output" && event.stream === "stdout") first.push(event.data);
    });
    await assert.rejects((await head.ready).write(payload), { name: "JobStdinClosed" });
    assert.equal((await head.ended).outcome?.exitCode, 0);
    assert.deepEqual(Buffer.concat(first), payload.subarray(0, 1));
  });

  test(`${backend} peer stdin bounds unacknowledged data when the guest never reads`, { skip, timeout: 120_000 }, async t => {
    const { target, key, grant, jobs } = await fixture(t);
    const ready = Promise.withResolvers();
    const read = peerJobRecordReader();
    const peers = new PeerSessions({ key, localLinks: [], admit: async () => false, async handle(_session, frame, body) {
      assert.equal(frame.operation, peerOperation.jobEvent);
      const records = read(body);
      assert.ok(records.ok);
      if (records.value.some(record => record.kind === "output")) ready.resolve();
      return {};
    } });
    t.after(() => peers.close());
    const session = await peers.connect(target, t.signal);
    const stream = session.frames.newStream();
    const call = (handle, body, offset) => session.frames.exchange({ operation: peerOperation.job, stream, handle, body, offset }, t.signal);
    const job = submission(target, grant, backend, "sh", ["-c", "printf 'ready\\n'; exec sleep 600"]);
    assert.deepEqual(parsePeerJobReply(await call(peerJobControl.start, encodePeerJobStart(job))).value, { admitted: true });
    const sizes = [jobInputWindowBytes / 2, jobInputWindowBytes / 4, jobInputWindowBytes / 8, jobInputWindowBytes / 8];
    const writing = sizes.map((size, index) => call(peerJobControl.input, new Uint8Array(size), BigInt(index + 1)));
    let acknowledged = 0;
    for (const pending of writing) void pending.then(() => { acknowledged++; }, () => {});
    try {
      await ready.promise;
      assert.equal(parsePeerJobInputReply(await call(peerJobControl.input, input, 6n)).value, "InvalidJobInput");
      assert.equal(parsePeerJobInputReply(await call(peerJobControl.input, input, 5n)).value, "JobStdinWindowFull");
      assert.equal(acknowledged, 0);
    } finally {
      await call(peerJobControl.cancel);
    }
    for (const pending of writing) assert.equal(parsePeerJobInputReply(await pending).value, "JobStdinClosed");

    const cancelled = new AbortController();
    const started = Promise.withResolvers();
    const jobWithWriter = submit(jobs, target, { ...job, id: randomUUID() }, AbortSignal.any([t.signal, cancelled.signal]), event => {
      if (event.type === "output") started.resolve();
    });
    const writer = await jobWithWriter.ready;
    const writingOne = assert.rejects(writer.write(new Uint8Array(jobInputWindowBytes / 2)), { name: "JobStdinClosed" });
    const writingTwo = assert.rejects(writer.write(new Uint8Array(jobInputWindowBytes / 2)), { name: "JobStdinClosed" });
    await assert.rejects(writer.write(input), { name: "JobStdinWindowFull" });
    await started.promise;
    const ending = assert.rejects(writer.end(), { name: "JobStdinClosed" });
    cancelled.abort();
    await Promise.all([writingOne, writingTwo, ending]);
    assert.deepEqual(await jobWithWriter.ended, { cancelled: true });
  });
}

test("peer stdin is refused without opt-in and after the job has ended", { skip: built, timeout: 120_000 }, async t => {
  const { target, key, grant } = await fixture(t);
  const peers = new PeerSessions({ key, localLinks: [], admit: async () => false, async handle() { return {}; } });
  t.after(() => peers.close());
  const session = await peers.connect(target, t.signal);
  const stream = session.frames.newStream();
  const call = (handle, body, offset) => session.frames.exchange({ operation: peerOperation.job, stream, handle, body, offset }, t.signal);
  const job = submission(target, grant, "wasm", "sleep", ["600"], false);
  assert.deepEqual(parsePeerJobReply(await call(peerJobControl.start, encodePeerJobStart(job))).value, { admitted: true });
  try { assert.equal(parsePeerJobInputReply(await call(peerJobControl.input, input, 1n)).value, "JobStdinUnavailable"); }
  finally { await call(peerJobControl.cancel); }
  assert.equal(parsePeerJobInputReply(await call(peerJobControl.input, input, 1n)).value, "JobStdinClosed");
});

test("native peer output arrives in full after its submitter resumes reading", {
  skip: built || (!native.available ? native.reason : false), timeout: 120_000,
}, async t => {
  const { jobs, target, grant } = await fixture(t);
  const start = submission(target, grant, "native-vm", "dd", ["if=/dev/zero", "bs=65536", "count=1024"], false);
  const paused = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let received = 0;
  const ended = jobs.submit(target, start, { signal: t.signal, async onEvent(event) {
    if (event.type !== "output" || event.stream !== "stdout") return;
    paused.resolve();
    await resume.promise;
    assert.equal(event.data.some(Boolean), false);
    received += event.data.length;
  } });
  try {
    await Promise.race([paused.promise, ended.then(() => assert.fail("Guest finished before streaming output"))]);
    assert.equal(received, 0);
  } finally {
    resume.resolve();
  }
  assert.equal((await ended).outcome?.exitCode, 0);
  assert.equal(received, 64 * peerBulkBytes);
});

test("input too large for a fleet argument reaches the guest over stdin as one job", { skip: built }, async t => {
  await using fleet = await startLoopbackFleet(t.signal);
  const input = "private-input".padEnd(65_537, "x");
  const flags = ["run", "--preset", "fleet", "--no-project", "--memory-mib", "96"];
  const history = async () => JSON.parse((await fleet.run(["ps", "--json"])).stdout);
  await assert.rejects(fleet.run([...flags, "--", "wc", "-c", input]), { code: 2, stdout: "" });
  assert.deepEqual(await history(), []);
  const child = spawn(process.execPath, [bin, ...flags, "--stdin", "--", "wc", "-c"],
    { env: { ...process.env, FABRIC_HOME: fleet.home }, signal: t.signal });
  const closed = once(child, "close");
  child.stdin.end(input);
  const [stdout, stderr, exit] = await Promise.all([buffer(child.stdout), buffer(child.stderr), closed]);
  assert.deepEqual(exit, [0, null], stderr.toString());
  assert.equal(stdout.toString().trim(), "65537");
  assert.deepEqual((await history()).map(job => job.state), ["succeeded"]);
});

test("fleet timing history separates streamed input from the same command with no input", { skip: built }, async t => {
  await using fleet = await startLoopbackFleet(t.signal);
  const command = ["--no-project", "--preset", "fleet", "--memory-mib", "96", "--", "true"];
  await fleet.run(["run", "--stdin", ...command]);
  await fleet.run(["run", ...command]);
  const [plain, streamed] = JSON.parse((await fleet.run(["ps", "--json"])).stdout);
  assert.equal(plain.state, "succeeded");
  assert.equal(streamed.state, "succeeded");
  assert.notEqual(plain.workload, streamed.workload);
});

test("fabric run --stdin passes binary input through each preset", { skip: built, timeout: 120_000 }, async t => {
  const { home } = await fixture(t);
  const cases = [["portable", "96", "wasm"], ["fleet", "96", "wasm"]];
  if (native.available) cases.push(["local", "128", "native-vm"], ["fleet", "128", "native-vm"]);
  for (const [preset, memory, backend] of cases) {
    const child = spawn(process.execPath, [bin, "run", "--no-project", "--preset", preset, "--stdin", "--cpus", "1", "--memory-mib", memory, "--", "od", "-An", "-tx1"],
      { env: { ...process.env, FABRIC_HOME: home }, signal: t.signal });
    const closed = once(child, "close");
    child.stdin.end(input);
    const [stdout, stderr, [code, signal]] = await Promise.all([buffer(child.stdout), buffer(child.stderr), closed]);
    assert.deepEqual([code, signal], [0, null], stderr.toString());
    assert.equal(stdout.toString().trim(), "61 00 62 0a 0d ff");
    assert.match(stderr.toString(), new RegExp(`\\nfabric: exit 0 · \\S+ ${backend} · \\d+\\.\\d s · fabric explain [0-9a-f]{8}\\n$`));
    t.diagnostic(`${preset} ${backend} ${stdout.toString().trim()}`);
  }
  // Many small reads from a pipe share frames and keep a window in flight. Every byte still arrives in order.
  const payload = randomBytes(8 * peerBulkBytes);
  const hashed = spawn(process.execPath, [bin, "run", "--no-project", "--preset", "fleet", "--stdin", "--cpus", "1", "--memory-mib", "96",
    "--", "sha256sum"], { env: { ...process.env, FABRIC_HOME: home }, signal: t.signal });
  const hashedClosed = once(hashed, "close");
  for (let at = 0; at < payload.length; at += 4096) {
    if (!hashed.stdin.write(payload.subarray(at, at + 4096))) await once(hashed.stdin, "drain");
  }
  hashed.stdin.end();
  const [digest, hashedStderr, [hashedCode]] = await Promise.all([buffer(hashed.stdout), buffer(hashed.stderr), hashedClosed]);
  assert.equal(hashedCode, 0, hashedStderr.toString());
  assert.equal(digest.toString().split(" ")[0], createHash("sha256").update(payload).digest("hex"));
  const closedOutput = spawn(process.execPath, [bin, "run", "--no-project", "--preset", "fleet", "--stdin", "--cpus", "1", "--memory-mib", "96",
    "--", "dd", "if=/dev/zero", "bs=65536", "count=1024"], { env: { ...process.env, FABRIC_HOME: home }, signal: t.signal });
  const closed = once(closedOutput, "close");
  closedOutput.stdin.end();
  closedOutput.stdout.once("data", () => closedOutput.stdout.destroy());
  const [stderr, [code]] = await Promise.all([buffer(closedOutput.stderr), closed]);
  // The local reader going away stops only the local copy. The guest finishes and its job keeps the log.
  assert.equal(code, 0, stderr.toString());
  assert.doesNotMatch(stderr.toString(), /EPIPE/);
  const job = JSON.parse(execFileSync(process.execPath, [bin, "inspect", exitLineJob(stderr.toString()), "--json"],
    { encoding: "utf8", env: { ...process.env, FABRIC_HOME: home } }));
  assert.deepEqual([job.state, job.exitCode, job.readerClosed], ["succeeded", 0, ["stdout"]]);
});
