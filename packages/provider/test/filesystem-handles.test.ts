import "../../../test/private-home.mjs";
import { createExportFileTables } from "../src/file-locks.ts";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createFilesystemOperations } from "../src/filesystem-provider.ts";
import type { FilesystemAccess } from "../src/filesystem-provider.ts";

// Each peer session numbers the handles of its own mounts from 1. Two sessions can mount one export at once.
// On 2026-12-08 a guest on the exporter and a guest on another provider both opened /hello as handle 1, and the
// exporter's guest read the other mount's entry and got EBADF.
function mount(scope: string): FilesystemAccess {
  let handle = 0;
  return { scope, mode: "rw", nextHandle: () => ++handle };
}

const readOnly = { read: true, write: false, truncate: false, append: false };

test("two mounts of one export that number their handles alike keep separate open files", async t => {
  const root = await mkdtemp(join(tmpdir(), "fabric-handles-"));
  const files = await createFilesystemOperations(root, createExportFileTables());
  t.after(async () => {
    await files.close();
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(join(root, "hello"), "hello");
  await writeFile(join(root, "other"), "other");
  const first = mount("a".repeat(64));
  const second = mount("b".repeat(64));

  const a = await files.execute({ op: "open", args: ["/hello", readOnly] }, first) as { handle: string };
  const b = await files.execute({ op: "open", args: ["/other", readOnly] }, second) as { handle: string };
  assert.equal(a.handle, b.handle, "both mounts number their first handle alike");

  const read = (handle: string, access: FilesystemAccess) => files.execute({ op: "read", args: [handle, 0, 5] }, access);
  assert.equal(Buffer.from(await read(a.handle, first) as Uint8Array).toString(), "hello");
  assert.equal(Buffer.from(await read(b.handle, second) as Uint8Array).toString(), "other");

  // Closing one mount's handle leaves the other mount's file open.
  await files.execute({ op: "closeFile", args: [b.handle] }, second);
  assert.equal(Buffer.from(await read(a.handle, first) as Uint8Array).toString(), "hello");
  await assert.rejects(read(b.handle, second), { code: "EBADF" });

  // Releasing a mount closes its own files only.
  const c = await files.execute({ op: "open", args: ["/other", readOnly] }, second) as { handle: string };
  await files.closeScope(second.scope);
  await assert.rejects(read(c.handle, second), { code: "EBADF" });
  assert.equal(Buffer.from(await read(a.handle, first) as Uint8Array).toString(), "hello");
});
