import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { borrowRegion } from "../federation/memory.mjs";

async function borrower(t, attach) {
  t.mock.method(os, "networkInterfaces", () => ({}));
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const directory = await mkdtemp(join(tmpdir(), "borrowed-memory-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const host = `${process.platform}-${process.arch}`;
  const bytes = Buffer.from("pager test double");
  await mkdir(join(directory, "native", host), { recursive: true });
  await writeFile(join(directory, "native", host, "pager.node"), bytes);
  await writeFile(join(directory, "native/manifest.json"), JSON.stringify({ [host]: {
    pager: { file: "pager.node", sha256: createHash("sha256").update(bytes).digest("hex") },
  } }));
  t.mock.method(process, "dlopen", (module, path) => {
    assert.equal(path, join(directory, "native", host, "pager.node"));
    module.exports = { probe: () => ({ userfaultfd: true }), attach };
  });
  const stream = () => ({ destroyed: false, destroy() { this.destroyed = true; },
    pause() {}, _handle: { readStop() {}, fd: 7 } });
  const control = stream(), paging = stream();
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
  return { control, paging, open: () => borrowRegion(memory, {
    transport: { kind: "sockets", control, paging }, assetBase: pathToFileURL(directory + "/"),
  }) };
}

test("a rejected pager attachment releases both borrowed-region streams", {
  skip: !["linux", "darwin"].includes(process.platform),
}, async t => {
  const failure = new Error("cannot attach this region");
  const { open, control, paging } = await borrower(t, () => { throw failure; });
  await assert.rejects(open(), error => error === failure);
  assert.equal(control.destroyed, true);
  assert.equal(paging.destroyed, true);
});

test("a failed borrowed-region close releases its paging stream and is not repeated", {
  skip: !["linux", "darwin"].includes(process.platform),
}, async t => {
  const failure = new Error("peer failed during revocation");
  let closes = 0;
  const { open, paging } = await borrower(t, () => ({
    async close() { closes++; throw failure; }, stats: () => ({}),
  }));
  const region = await open();
  await Promise.all(Array.from({ length: 2 }, () => assert.rejects(region.close(), error => error === failure)));
  assert.equal(paging.destroyed, true);
  assert.equal(closes, 1);
});
