import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { jobRecordReader } from "../src/job-record.ts";
import { executeCli } from "../src/sdk-process.ts";
import { createFabric } from "../src/sdk.ts";

const jobId = "123e4567-e89b-12d3-a456-426614174000";
const reportLine = `fabric: job ${jobId} · deterministic fixture\n`;
const registered = JSON.stringify({ type: "registered", id: jobId }) + "\n";
const settled = JSON.stringify({ type: "settled", id: jobId, state: "succeeded", provider: "peer", backend: "wasm",
  clipped: { stdout: false, stderr: true }, exitCode: 0 }) + "\n";
const oneMiB = 1 << 20;

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), "fabric-sdk-process-"));
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  const reports = new PassThrough();
  const records = new PassThrough();
  child.stdio = [child.stdin, child.stdout, child.stderr, reports, records];
  child.kill = t.mock.fn(signal => {
    child.stdout.end();
    child.stderr.end();
    reports.end();
    records.end();
    queueMicrotask(() => child.emit("close", null, signal));
  });
  const hook = t.mock.method(childProcess, "spawn", () => child);
  syncBuiltinESMExports();
  t.after(() => {
    hook.mock.restore();
    syncBuiltinESMExports();
    return rm(home, { recursive: true, force: true });
  });
  return { home, child, reports, records, spawn: hook };
}

async function submitted(t) {
  const scripted = await fixture(t);
  const fabric = createFabric({ home: scripted.home, project: scripted.home });
  t.after(() => fabric.close());
  return { ...scripted, job: fabric.submit("true", [], { placement: "portable", project: false }) };
}

function exit(child, reports, records, code = 0) {
  reports.end();
  records.end();
  child.stdout.end();
  child.stderr.end();
  child.emit("close", code, null);
}

test("cancellation after the child writes its registration retains the job ID", async t => {
  const { home, child, records } = await fixture(t);

  const reason = new Error("caller cancelled after the report write");
  const controller = new AbortController();
  const onRecord = t.mock.fn();
  const sinkEntered = Promise.withResolvers();
  const releaseSink = Promise.withResolvers();

  const result = executeCli(
    ["env", "exec", "worker", "--report-fd", "3", "--", "worker"],
    home,
    {
      signal: controller.signal, onRecord,
      onStdout() {
        sinkEntered.resolve();
        return releaseSink.promise;
      },
    },
  );

  child.stdout.write("stdout before cancellation");
  await sinkEntered.promise;

  records.write(Buffer.from(registered));
  controller.abort(reason);

  await assert.rejects(result, error => error === reason);
  assert.deepEqual(onRecord.mock.calls.map(call => call.arguments[0]), [JSON.parse(registered)]);
  assert.deepEqual(child.kill.mock.calls.map(call => call.arguments), [["SIGTERM"]]);
  releaseSink.resolve();
});

test("the report stays bounded and human text never identifies a job", async t => {
  const { home, child, reports, records } = await fixture(t);

  const onRecord = t.mock.fn();
  const resultPromise = executeCli(["run", "--report-fd", "3", "--record-fd", "4", "--", "fixture"], home, { onRecord });

  const prefix = Buffer.from(reportLine);
  const padding = Buffer.alloc(oneMiB + 128 - prefix.length, 0x78);
  reports.write(Buffer.concat([prefix, padding]));
  child.stdout.write(Buffer.from("complete"));
  exit(child, reports, records);

  const result = await resultPromise;
  assert.equal(result.id, undefined);
  assert.equal(result.settled, undefined);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout.toString(), "complete");
  assert.equal(Buffer.byteLength(result.diagnostics), oneMiB);
  assert.equal(result.clipped.diagnostics, true);
  assert.equal(onRecord.mock.callCount(), 0);
});

test("records identify and settle a job whatever the report says, even split byte by byte", async t => {
  for (const report of ["", "Job created: something else\n", reportLine.replace(jobId, "00000000-0000-0000-0000-000000000000")]) {
    const { home, child, reports, records } = await fixture(t);
    const onRecord = t.mock.fn();
    const resultPromise = executeCli(["run"], home, { onRecord });
    reports.write(report);
    for (const byte of Buffer.from(registered + settled)) records.write(Buffer.of(byte));
    exit(child, reports, records);
    const result = await resultPromise;
    assert.equal(result.id, jobId);
    assert.deepEqual(result.settled, JSON.parse(settled));
    assert.equal(result.diagnostics, report);
    assert.deepEqual(onRecord.mock.calls.map(call => call.arguments[0]), [JSON.parse(registered), JSON.parse(settled)]);
  }
});

test("an invalid record stops the CLI and rejects the result", async t => {
  const other = registered.replace(jobId, "00000000-0000-0000-0000-000000000000");
  for (const [stream, error] of [
    ["{\"type\":\"registered\"\n", /not JSON/],
    [registered.replace('"}', '","extra":1}'), /unexpected extra/],
    [registered.replace('"type"', '"type":"registered","type"'), /not JSON/],
    [settled, /settlement before registration/],
    [registered + other, /second registration/],
    [registered + settled.replace(jobId, "00000000-0000-0000-0000-000000000000"), /settlement for another job/],
    [registered + settled + settled, /follows the settlement/],
    [registered + settled.replace('"exitCode":0', '"exitCode":1'), /succeeded job lacks exit 0/],
    [registered + settled.replace('"state":"succeeded"', '"state":"refused"'), /refused job has an exitCode/],
    [Buffer.alloc(4096, 0x20), /exceeds 4096 bytes/],
    [Buffer.concat([Buffer.from('{"type":"registered","id":"'), Buffer.of(0xff), Buffer.from('"}\n')]), /not UTF-8/],
  ]) {
    const { home, child, records } = await fixture(t);
    const result = executeCli(["run"], home);
    records.write(stream);
    await assert.rejects(result, error);
    assert.deepEqual(child.kill.mock.calls.map(call => call.arguments), [["SIGTERM"]]);
  }
});

test("a record cut off at exit rejects the result", async t => {
  const { home, child, reports, records } = await fixture(t);
  const result = executeCli(["run"], home);
  records.write(registered + settled.slice(0, -1));
  exit(child, reports, records);
  await assert.rejects(result, /unterminated line/);
});

test("a job command that exits 0 without its records rejects and is not run again", async t => {
  for (const [stream, error] of [
    ["", /exited 0 without registering a job/],
    [registered, new RegExp(`exited 0 without settling job ${jobId}`)],
  ]) {
    const { child, reports, records, spawn, job } = await submitted(t);
    records.write(Buffer.from(stream));
    child.stdout.write("looks complete");
    exit(child, reports, records);
    await assert.rejects(job.result, error);
    if (stream) assert.equal(await job.id, jobId);
    else await assert.rejects(job.id, error);
    assert.equal(spawn.mock.callCount(), 1);
  }
});

test("a failed job resolves with only what its records confirm and is not run again", async t => {
  const failed = settled.replace('"state":"succeeded"', '"state":"failed"').replace('"exitCode":0', '"exitCode":7');
  for (const [name, stream, code, id, confirmed] of [
    ["nonzero guest exit", registered + failed, 7, jobId, JSON.parse(failed)],
    ["CLI ended before it settled", registered, 1, jobId, undefined],
    ["usage error before any job", "", 2, undefined, undefined],
  ]) {
    const { child, reports, records, spawn, job } = await submitted(t);
    records.write(Buffer.from(stream));
    child.stderr.write("fabric: --memory-mib needs a whole number\n");
    exit(child, reports, records, code);
    const result = await job.result;
    assert.equal(result.exitCode, code, name);
    assert.equal(result.id, id, name);
    assert.deepEqual(result.settled, confirmed, name);
    if (id) assert.equal(await job.id, id, name);
    else await assert.rejects(job.id, /--memory-mib needs a whole number/, name);
    assert.equal(spawn.mock.callCount(), 1, name);
  }
});

test("cancelling a registered job keeps its ID and settles nothing", async t => {
  const { child, records, spawn, job } = await submitted(t);
  records.write(Buffer.from(registered));
  job.cancel();
  await assert.rejects(job.result, /Fabric submission cancelled/);
  assert.equal(await job.id, jobId);
  assert.deepEqual(child.kill.mock.calls.map(call => call.arguments), [["SIGTERM"]]);
  assert.equal(spawn.mock.callCount(), 1);
});

test("SDK and Bazel accept the same final byte of a record line", async () => {
  const fixture = new URL("../../../native/bazel/testdata/job-records.json", import.meta.url);
  const { maxLineBytes, registered, settled } = JSON.parse(await readFile(fixture, "utf8"));
  const read = size => jobRecordReader().push(Buffer.from(
    JSON.stringify(registered) + "\n" + JSON.stringify(settled).padEnd(size - 1) + "\n"));
  assert.deepEqual(read(maxLineBytes), [registered, settled]);
  assert.throws(() => read(maxLineBytes + 1), /exceeds/);
});
