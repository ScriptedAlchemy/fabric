import "./private-home.mjs";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { probeNativeJob } from "@fabric/guest/native-job";
import { buildLockProof, buildMapwrite, spanBuildUnavailable } from "../scripts/build-span.mjs";
import { matrixTable, nativeGuests, runAppendSemantics, runLockSemantics, runMappingClaims, runMatrix } from "../scripts/shared-export-matrix.mjs";

const probe = await probeNativeJob();
const skip = process.arch !== "arm64" ? "needs an ARM64 guest" : !probe.available ? probe.reason : spanBuildUnavailable() ?? false;

// Two native guests mount one export, as two span members do. Each in turn changes it and the other checks the result.
test("native guests see each other's finished changes, mapped writes and programs at their next command", { skip }, async t => {
  const root = await mkdtemp(join(tmpdir(), "fabric-shared-export-"));
  const tools = await mkdtemp(join(tmpdir(), "fabric-shared-export-tools-"));
  let guests;
  t.after(async () => {
    await guests?.close();
    await Promise.all([rm(root, { recursive: true, force: true }), rm(tools, { recursive: true, force: true })]);
  });
  const mapwrite = buildMapwrite(tools);
  guests = await nativeGuests(root);
  for (const [writer, reader] of [[guests.writer, guests.reader], [guests.reader, guests.writer]]) {
    const cells = await runMatrix({ root, writer, reader, mapwrite });
    assert.deepEqual(cells.filter(cell => !cell.ok), [], matrixTable(cells));
  }
});

test("one native guest at a time maps a shared file writable, and the next sees its writes", { skip }, async t => {
  const root = await mkdtemp(join(tmpdir(), "fabric-shared-mapping-"));
  const tools = await mkdtemp(join(tmpdir(), "fabric-shared-mapping-tools-"));
  let guests;
  t.after(async () => {
    await guests?.close();
    await Promise.all([rm(root, { recursive: true, force: true }), rm(tools, { recursive: true, force: true })]);
  });
  const mapwrite = buildMapwrite(tools);
  guests = await nativeGuests(root);
  for (const [holder, contender] of [[guests.writer, guests.reader], [guests.reader, guests.writer]]) {
    assert.deepEqual(await runMappingClaims({ root, holder, contender, mapwrite }), []);
  }
});

test("native guests append complete records at the owner", { skip }, async t => {
  const root = await mkdtemp(join(tmpdir(), "fabric-shared-append-"));
  let guests;
  t.after(async () => {
    await guests?.close();
    await rm(root, { recursive: true, force: true });
  });
  guests = await nativeGuests(root);
  for (const [writer, reader] of [[guests.writer, guests.reader], [guests.reader, guests.writer]]) {
    await runAppendSemantics({ root, writer, reader });
  }
});

test("native guests coordinate advisory locks at the owner", { skip }, async t => {
  const root = await mkdtemp(join(tmpdir(), "fabric-shared-semantics-"));
  const tools = await mkdtemp(join(tmpdir(), "fabric-shared-semantics-tools-"));
  let guests;
  t.after(async () => {
    await guests?.close();
    await Promise.all([rm(root, { recursive: true, force: true }), rm(tools, { recursive: true, force: true })]);
  });
  const lockproof = buildLockProof(tools);
  guests = await nativeGuests(root);
  for (const [first, second] of [[guests.writer, guests.reader], [guests.reader, guests.writer]]) {
    const lock = await runLockSemantics({ root, writer: guests.writer, reader: guests.reader, lockproof, holder: first, contender: second });
    assert.equal(lock.ok, true, JSON.stringify(lock));
  }
});
