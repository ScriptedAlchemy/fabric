import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { executeCli } from "../src/sdk-process.ts";

const jobId = "123e4567-e89b-12d3-a456-426614174000";
const reportLine = `fabric: job ${jobId} · deterministic fixture\n`;
const oneMiB = 1 << 20;

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), "fabric-sdk-process-"));
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  const reports = new PassThrough();
  child.stdio = [child.stdin, child.stdout, child.stderr, reports];
  child.kill = t.mock.fn(signal => {
    child.stdout.end();
    child.stderr.end();
    reports.end();
    queueMicrotask(() => child.emit("close", null, signal));
  });
  const hook = t.mock.method(childProcess, "spawn", () => child);
  syncBuiltinESMExports();
  t.after(() => {
    hook.mock.restore();
    syncBuiltinESMExports();
    return rm(home, { recursive: true, force: true });
  });
  return { home, child, reports };
}

test("cancellation after the child writes fd3 retains the job ID", async t => {
  const { home, child, reports } = await fixture(t);

  const reason = new Error("caller cancelled after the report write");
  const controller = new AbortController();
  const onId = t.mock.fn();
  const sinkEntered = Promise.withResolvers();
  const releaseSink = Promise.withResolvers();

  const result = executeCli(
    ["env", "exec", "worker", "--report-fd", "3", "--", "worker"],
    home,
    {
      signal: controller.signal,
      onStdout() {
        sinkEntered.resolve();
        return releaseSink.promise;
      },
    },
    onId,
  );

  child.stdout.write("stdout before cancellation");
  await sinkEntered.promise;

  // Abort in the same turn as the write, before the report reader can consume it.
  reports.write(Buffer.from(reportLine));
  controller.abort(reason);

  await assert.rejects(result, error => error === reason);
  assert.deepEqual(onId.mock.calls.map(call => call.arguments), [[jobId]]);
  assert.deepEqual(child.kill.mock.calls.map(call => call.arguments), [["SIGTERM"]]);
  releaseSink.resolve();
});

test("fd3 remains bounded and identifies a job through a large report", async t => {
  const { home, child, reports } = await fixture(t);

  const onId = t.mock.fn();
  const resultPromise = executeCli(["run", "--report-fd", "3", "--", "fixture"], home, {}, onId);

  const prefix = Buffer.from(reportLine);
  const padding = Buffer.alloc(oneMiB + 128 - prefix.length, 0x78);
  reports.write(Buffer.concat([prefix, padding]));
  reports.end();
  child.stdout.end(Buffer.from("complete"));
  child.stderr.end();
  child.emit("close", 0, null);

  const result = await resultPromise;
  assert.equal(result.id, jobId);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout.toString(), "complete");
  assert.equal(Buffer.byteLength(result.diagnostics), oneMiB);
  assert.equal(result.clipped.diagnostics, true);
  assert.deepEqual(onId.mock.calls.map(call => call.arguments), [[jobId]]);
});
