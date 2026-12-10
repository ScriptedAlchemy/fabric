import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { probeNativeJob } from "@fabric/guest/native-job";
import { matrixTable, nativeGuests, runMatrix } from "../scripts/shared-export-matrix.mjs";

const probe = await probeNativeJob();
const skip = probe.available ? false : probe.reason;

// Two native guests mount one export, as two span members do. Each in turn changes it and the other checks the result.
test("native guests see each other's finished changes and programs at their next command", { skip }, async t => {
  const root = await mkdtemp(join(tmpdir(), "fabric-shared-export-"));
  let guests;
  t.after(async () => {
    await guests?.close();
    await rm(root, { recursive: true, force: true });
  });
  guests = await nativeGuests(root);
  for (const [writer, reader] of [[guests.writer, guests.reader], [guests.reader, guests.writer]]) {
    const cells = await runMatrix({ root, writer, reader });
    assert.deepEqual(cells.filter(cell => !cell.ok), [], matrixTable(cells));
  }
});
