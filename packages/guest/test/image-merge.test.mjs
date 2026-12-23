import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { fstatSync } from "node:fs";
import { mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { flattenLayers } from "@fabric/guest/image-layers";
import { mergeLayers } from "@fabric/guest/image-merge";
import { RootArchiveError } from "@fabric/guest/root-image";
import { sha256 } from "../../../test/stand-in-registry.mjs";
import { tar } from "../../../test/root-tar.mjs";

const many = Array.from({ length: 30_000 }, (_, index) => ({ path: `d${index % 100}/file-${index}`, data: "x" }));

async function image(t, ...layers) {
  const directory = await mkdtemp(join(tmpdir(), "fabric-merge-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const files = await Promise.all(layers.map(async (entries, index) => {
    const bytes = tar(entries), path = join(directory, String(index));
    await writeFile(path, gzipSync(bytes, { level: 1 }));
    return { path, compression: "gzip", diffId: sha256(bytes) };
  }));
  return { layers: files, output: () => open(join(directory, "flat.tar"), "w"), read: () => readFile(join(directory, "flat.tar")) };
}

const threads = () => process.getActiveResourcesInfo().filter(name => name === "Worker" || name === "MessagePort").length;
/** Checks later that this process closed a file. Another thread may have been given its number since. */
function closing({ fd }) {
  const { dev, ino } = fstatSync(fd);
  return () => {
    let now;
    try { now = fstatSync(fd); }
    catch (error) { assert.equal(error.code, "EBADF"); return; }
    assert.notDeepEqual([now.dev, now.ino], [dev, ino], "the file is still open");
  };
}

test("a merge in its own thread gives the same archive and leaves the provider's thread free", async t => {
  const { layers, output, read } = await image(t, many, [{ path: "d1/.wh.file-1" }, { path: "upper", data: "upper" }]);
  const options = { layers, signal: t.signal, maxBytes: 2 ** 30, workingDir: "/srv/app" };
  const flat = await flattenLayers(layers, options);
  let expected, file = await output();
  try { expected = await flat.write(file, t.signal); }
  finally { await file.close(); }
  const archive = await read();

  file = await output();
  const closed = closing(file), own = process.threadCpuUsage(), all = process.cpuUsage();
  {
    await using merged = await mergeLayers(options);
    assert.deepEqual([merged.archiveBytes, merged.imageBytes], [flat.archiveBytes, flat.imageBytes]);
    assert.deepEqual(await merged.write(file), expected);
    closed();
  }
  const here = process.threadCpuUsage(own), everywhere = process.cpuUsage(all);
  assert.ok(4 * (here.user + here.system) < everywhere.user + everywhere.system, `${here.user + here.system} of ${everywhere.user + everywhere.system} µs of CPU time in the caller's thread`);
  assert.deepEqual(await read(), archive);
  assert.equal(threads(), 0);
});

test("an image that takes too much memory or time fails alone, and so does one that is refused", async t => {
  const { layers } = await image(t, many), options = { layers, signal: t.signal, maxBytes: 2 ** 30 };
  const refused = (changed, message) => assert.rejects(mergeLayers({ ...options, ...changed }), error => error instanceof RootArchiveError && message.test(error.message));
  await refused({ memoryMiB: 8 }, /more than 8 MiB of memory to unpack/);
  await refused({ timeoutMs: 1 }, /more than 0.001 seconds to unpack/);
  await refused({ maxBytes: 1024 }, /unpacks to more than the 1024 bytes/);
  await assert.rejects(mergeLayers({ ...options, layers: [{ ...layers[0], path: layers[0].path + "-missing" }] }), /ENOENT/);
  assert.equal(threads(), 0);
  await using merged = await mergeLayers(options);
  assert.ok(merged.archiveBytes > 0, "the next image is merged as usual");
});

test("cancelling a merge ends its thread and closes the file it writes", async t => {
  const { layers, output } = await image(t, many), reason = new Error("the job was cancelled");
  const start = signal => mergeLayers({ layers, signal, maxBytes: 2 ** 30 });
  await assert.rejects(start(AbortSignal.abort(reason)), error => error === reason);
  const reading = new AbortController(), started = start(reading.signal);
  reading.abort(reason);
  await assert.rejects(started, error => error === reason);
  assert.equal(threads(), 0);

  const writing = new AbortController(), merged = await start(writing.signal), file = await output(), closed = closing(file);
  const written = merged.write(file);
  writing.abort(reason);
  await assert.rejects(written, error => error === reason);
  closed();
  assert.equal(threads(), 0);

  // A merge that is given up between its two steps, as when the disk has no room for the archive.
  await (await start(t.signal))[Symbol.asyncDispose]();
  assert.equal(threads(), 0);
});
