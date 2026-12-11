import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "@rstest/core";
import { bootNodeMachine, loadNodeRemote } from "@fabric/client/node";
import { createFilesystemServer } from "@fabric/provider/filesystem-provider";
import { buildLockProof, buildMapwrite, spanBuildUnavailable } from "../../../scripts/build-span.mjs";
import { matrixTable, runAppendSemantics, runLockSemantics, runMatrix } from "../../../scripts/shared-export-matrix.mjs";
import { skipReason } from "../capability-test.ts";
import { kernelMissing, remoteBuild } from "./build.ts";

// Two Wasm guests mount one directory through the provider's filesystem server, as two span members do.
async function twoGuests(onTestFinished, cache) {
  const root = await mkdtemp(join(tmpdir(), "fabric-shared-export-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const token = randomBytes(32).toString("hex");
  const storage = await createFilesystemServer({ root, token });
  storage.listen(0, "127.0.0.1");
  await once(storage, "listening");
  onTestFinished(() => storage.close());
  const manifest = remoteBuild().disk;
  const { openFilesystem } = await loadNodeRemote(manifest, "filesystem");
  const guest = async () => {
    const vm = await bootNodeMachine(manifest, { cpus: 1, memoryMiB: 256 });
    onTestFinished(() => vm.stop());
    await vm.mount("/work", openFilesystem(`http://127.0.0.1:${storage.address().port}`, { token }), cache ? { cache } : {});
    return async command => {
      const result = await vm.exec("sh", ["-c", command]);
      assert.equal(result.exitCode, 0, `${command}\n${result.stderr}`);
      return result.stdout;
    };
  };
  return { root, writer: await guest(), reader: await guest() };
}

const matrixUnavailable = kernelMissing || spanBuildUnavailable();
test.skipIf(Boolean(matrixUnavailable))("Wasm guests with uncached mounts see each other's finished changes, mapped writes and programs at their next command", skipReason(matrixUnavailable), async ({ onTestFinished }) => {
  const { root, writer, reader } = await twoGuests(onTestFinished, "none");
  const tools = await mkdtemp(join(tmpdir(), "fabric-shared-export-tools-"));
  onTestFinished(() => rm(tools, { recursive: true, force: true }));
  const mapwrite = buildMapwrite(tools);
  for (const [first, second] of [[writer, reader], [reader, writer]]) {
    const cells = await runMatrix({ root, writer: first, reader: second, mapwrite });
    assert.deepEqual(cells.filter(cell => !cell.ok), [], matrixTable(cells));
  }
});

test.skipIf(Boolean(kernelMissing))("Wasm guests append complete records at the owner", skipReason(kernelMissing), async ({ onTestFinished }) => {
  const { root, writer, reader } = await twoGuests(onTestFinished, "none");
  for (const [first, second] of [[writer, reader], [reader, writer]]) {
    await runAppendSemantics({ root, writer: first, reader: second });
  }
});

test.skipIf(Boolean(matrixUnavailable))("Wasm guests coordinate advisory locks at the owner", skipReason(matrixUnavailable), async ({ onTestFinished }) => {
  const { root, writer, reader } = await twoGuests(onTestFinished, "none");
  const tools = await mkdtemp(join(tmpdir(), "fabric-shared-export-locks-"));
  onTestFinished(() => rm(tools, { recursive: true, force: true }));
  const lockproof = buildLockProof(tools);
  for (const [holder, contender] of [[writer, reader], [reader, writer]]) {
    const lock = await runLockSemantics({ root, writer, reader, lockproof, holder, contender });
    assert.equal(lock.ok, true, JSON.stringify(lock));
  }
});

test.skipIf(Boolean(kernelMissing))("a timed cache reads a file another guest grew in full once it sees the new size", skipReason(kernelMissing), async ({ onTestFinished }) => {
  const { root, writer, reader } = await twoGuests(onTestFinished);
  await writeFile(join(root, "grown"), "upd");
  assert.equal(await reader("cat /work/grown"), "upd");
  await writer("printf updated > /work/grown");
  // The reader keeps the old size until its cache expires. Wait for the new size, then read the file.
  const bytes = await reader("until [ \"$(stat -c %s /work/grown)\" = 7 ]; do sleep 0.05; done; od -An -c /work/grown");
  assert.deepEqual(bytes.trim().split(/\s+/), [..."updated"]);
});
