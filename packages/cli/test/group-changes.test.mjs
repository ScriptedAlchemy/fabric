import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { verifyGroupChanges } from "../src/group-changes.ts";

function file(content, mode = 0o644) {
  return { kind: "file", mode, size: Buffer.byteLength(content), sha256: createHash("sha256").update(content).digest("hex") };
}

async function fixture(t, selectors = ["tree"]) {
  const dir = await mkdtemp(join(tmpdir(), "group-changes-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const baseline = new Map([["tree", { kind: "directory", mode: 0o755 }], ["tree/old", file("old")], ["link", { kind: "symlink", target: "tree" }]]);
  return async (changes, blob = "") => {
    await writeFile(join(dir, ".fabric-changes.json"), JSON.stringify(changes));
    await writeFile(join(dir, ".fabric-changes.bin"), blob);
    return verifyGroupChanges(dir, selectors, baseline, t.signal);
  };
}

test("change bundles concatenate only changed content, including files larger than a read buffer", async t => {
  const verify = await fixture(t);
  const big = "x".repeat(300_000);
  const changes = [
    { path: "tree/a", before: null, after: file(big) },
    { path: "tree/b", before: null, after: file("next") },
    { path: "tree/link", before: null, after: { kind: "symlink", target: "../outside" } },
    { path: "tree/old", before: file("old"), after: file("old", 0o700) },
  ];
  assert.deepEqual(await verify(changes, big + "next"), changes);
  await assert.rejects(verify(changes, big + "wrong"), /digest/);
  await assert.rejects(verify(changes, big), /Truncated/);
  await assert.rejects(verify(changes, big + "nextold"), /extra/);
});

test("a change must match the checkout, stay in scope and leave a coherent subtree", async t => {
  const verify = await fixture(t);
  const change = { path: "tree/old", before: file("old"), after: null };
  const removeTree = { path: "tree", before: { kind: "directory", mode: 0o755 }, after: null };
  await verify([removeTree, change]);
  await assert.rejects(verify([removeTree]), /Missing directory/);
  await assert.rejects(verify([change, change]), /unique/);
  await assert.rejects(verify([change, removeTree]), /order/);
  await assert.rejects(verify([{ ...change, before: file("another") }]), /baseline/);
  await assert.rejects(verify([{ ...change, after: change.before }]), /Redundant/);
  await assert.rejects(verify([{ ...change, after: { ...file("x"), mode: 0o4777 } }]), /entry/);
  for (const path of ["tree/../file", "tree-other", "/tree/file", "tree//file", "tree/."]) {
    await assert.rejects(verify([{ ...change, path }]), /path/);
  }
});

test("exact selections may create missing ancestors but cannot cross a link or file", async t => {
  for (const path of ["link/sub/file", "tree/old/child", "missing/sub/file"]) {
    const verify = await fixture(t, [path]);
    const result = verify([{ path, before: null, after: file("a") }], "a");
    if (path.startsWith("missing/")) await result;
    else await assert.rejects(result, /ancestor/);
  }
});
