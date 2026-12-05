import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ClusterFileDisk } from "../lab/federation/cluster-disk.mjs";

test("cluster block I/O touches guest pages in userspace", async t => {
  const directory = await mkdtemp(join(tmpdir(), "cluster-disk-"));
  t.after(() => rm(directory, { recursive: true }));
  const path = join(directory, "disk");
  await writeFile(path, new Uint8Array(8192));
  const disk = new ClusterFileDisk(path);
  t.after(() => disk.close());
  const memory = new Uint8Array(new SharedArrayBuffer(4096));
  for (const name of ["readSync", "writeSync"]) {
    const real = fs[name];
    t.mock.method(fs, name, function (fd, bytes, ...args) {
      assert.notEqual(bytes.buffer, memory.buffer);
      return real.call(fs, fd, bytes, ...args);
    });
  }
  const first = memory.subarray(512, 1024), second = memory.subarray(2048, 3072);
  first.fill(0x1a);
  second.fill(0xcc);
  disk.write(1536, [first, second]);
  memory.fill(0);
  disk.read(1536, [first, second]);
  assert.ok(first.every(b => b === 0x1a));
  assert.ok(second.every(b => b === 0xcc));
  assert.equal(memory[1024], 0);
});
