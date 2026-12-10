import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { rm } from "node:fs/promises";
import { test } from "@rstest/core";
import { bootNodeMachine, loadNodeRemote } from "@fabric/client/node";
import { createFilesystemServer } from "@fabric/provider/filesystem-provider";
import { skipReason } from "../capability-test.ts";
import { prepareSpanProof, spanBuildUnavailable, spanResults } from "../../span-agent-support.mjs";
import { kernelMissing, remoteBuild } from "./build.ts";

const unavailable = kernelMissing || spanBuildUnavailable;

// The agent reaches the Wasm guest through a Fabric filesystem export, as a span member's files do.
test.skipIf(Boolean(unavailable))("fabric-span places processes on a second member in a Wasm guest and keeps their semantics", skipReason(unavailable), async ({ onTestFinished }) => {
  const { dir, args, cases } = prepareSpanProof("/work");
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const token = randomBytes(32).toString("hex");
  const storage = await createFilesystemServer({ root: dir, token });
  storage.listen(0, "127.0.0.1");
  await once(storage, "listening");
  onTestFinished(() => storage.close());
  const manifest = remoteBuild().disk;
  const { openFilesystem } = await loadNodeRemote(manifest, "filesystem");
  const guest = await bootNodeMachine(manifest, { cpus: 5, memoryMiB: 2048 });
  onTestFinished(() => guest.stop());
  await guest.mount("/work", openFilesystem(`http://127.0.0.1:${storage.address().port}`, { token }));
  const result = await guest.exec("/bin/sh", args, { env: { LOOPS: "20000" } });
  console.log(result.stdout);
  assert.equal(result.exitCode, 0, result.stderr);
  const { results, failures } = spanResults(result.stdout);
  for (const name of cases) assert.equal(results.get(name)?.ok, true, results.get(name)?.line ?? `${name} did not run`);
  assert.equal(failures, 0);
});
