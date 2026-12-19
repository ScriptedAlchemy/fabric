import "./private-home.mjs";
import assert from "node:assert/strict";
import { testSpanGo } from "../scripts/build-span.mjs";
import { rm } from "node:fs/promises";
import test from "node:test";
import { probeNativeJob, runNativeJob } from "@fabric/guest/native-job";
import { prepareSpanProof, spanBuildUnavailable, spanResults } from "./span-agent-support.mjs";

const probe = await probeNativeJob();
const skip = spanBuildUnavailable || (process.arch === "arm64" ? !probe.available && probe.reason : "needs an ARM64 guest");

test("fabric-span places processes on a second member in a native guest and keeps their semantics", { skip }, async t => {
  const { dir, args, cases } = prepareSpanProof("/work");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const result = await runNativeJob("/bin/sh", args, {
    cpus: 5, memoryMiB: 4096, timeoutMs: 30 * 60_000, mounts: [{ host: dir, guest: "/work" }],
  });
  const stdout = Buffer.from(result.stdout).toString();
  t.diagnostic(stdout);
  assert.equal(result.exitCode, 0, Buffer.from(result.stderr).toString());
  const { results, failures } = spanResults(stdout);
  for (const name of cases) assert.equal(results.get(name)?.ok, true, results.get(name)?.line ?? `${name} did not run`);
  assert.equal(failures, 0);
});

test("the fabric-span frame codec and placement rule pass their Go tests", { skip: spanBuildUnavailable ?? false }, () => {
  assert.match(testSpanGo(), /^ok\s+fabric-span\b/m);
});
