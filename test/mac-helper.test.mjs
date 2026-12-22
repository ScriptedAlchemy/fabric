import "./private-home.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import AdmZip from "adm-zip";
import { macInputs, restoreMacHelper } from "../scripts/fleet-ci/mac-helper.mjs";

const workflow = ".github/workflows/unkernel.yml";
const repository = "owner/fabric";
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const inputs = { source: sha256("sources"), key: "native-darwin-arm64-" + sha256("inputs") };
const directory = "darwin-arm64/node/native";
const binary = Buffer.from("signed helper");
const record = { file: "unkernel-vz", source: inputs.source, sha256: sha256(binary) };

test("the macOS key follows helper inputs, not test sources, Bazel or notices", () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "mac-inputs-"));
  const write = (file, value) => {
    const path = join(root.path, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, value);
  };
  const relevant = [workflow, "scripts/build-native.mjs", "scripts/native-image-check.mjs",
    "native/vz/unkernel-vz.swift", "native/vz/unkernel-vz.entitlements", "native/vz/network/main.go",
    "native/vz/network/go.mod", "native/vz/network/go.sum"];
  for (const file of relevant) write(file, file);
  const initial = macInputs(root.path);
  for (const file of ["native/vz/network/main_test.go", "native/bazel/go.mod", "scripts/build-native-notices.mjs"]) write(file, "changed");
  assert.deepEqual(macInputs(root.path), initial);
  for (const file of relevant) {
    write(file, "changed");
    assert.notEqual(macInputs(root.path).key, initial.key, file);
    write(file, file);
  }
});

function fixture({ producer, artifact, manifest, mergeBase = "a".repeat(40), mainTip = { object: { sha: "c".repeat(40) } } } = {}) {
  const zip = new AdmZip();
  zip.addFile(`${directory}/darwin-arm64/unkernel-vz`, binary);
  zip.addFile(`${directory}/manifest.json`, Buffer.from(JSON.stringify({ "darwin-arm64": { "unkernel-vz": { ...record, ...manifest } } })));
  zip.addFile("NOTICES.txt", Buffer.from("obsolete notices"));
  const bytes = zip.toBuffer();
  const origin = { id: 12, head_branch: "main", head_sha: "a".repeat(40), repository_id: 1, head_repository_id: 1 };
  const repo = { full_name: repository };
  return path => {
    const prefix = `repos/${repository}/actions/`;
    if (path === prefix + "artifacts?name=" + inputs.key) return JSON.stringify({ artifacts: [
      { id: 15, name: inputs.key, expired: false, workflow_run: origin, digest: "sha256:" + sha256(bytes), ...artifact },
    ] });
    if (path === prefix + "runs/12") return JSON.stringify({ ...origin, event: "push", path: workflow,
      repository: repo, head_repository: repo, conclusion: "success", ...producer });
    if (path === `repos/${repository}/git/ref/heads/main`) return JSON.stringify(mainTip);
    if (path === `repos/${repository}/compare/${"a".repeat(40)}...${"c".repeat(40)}?per_page=1&page=2`) {
      return JSON.stringify({ merge_base_commit: { sha: mergeBase } });
    }
    assert.equal(path, prefix + "artifacts/15/zip");
    return bytes;
  };
}

test("only the verified helper and manifest are restored from a successful main push", () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "mac-hit-"));
  assert.equal(restoreMacHelper(inputs, repository, root.path, fixture()), "a".repeat(40));
  assert.deepEqual(readFileSync(join(root.path, directory, "darwin-arm64/unkernel-vz")), binary);
  assert.deepEqual(JSON.parse(readFileSync(join(root.path, directory, "manifest.json"))), { "darwin-arm64": { "unkernel-vz": record } });
  assert.equal(existsSync(join(root.path, "NOTICES.txt")), false);
});

test("wrong keys, expired artifacts, forks, PRs and failed producers cannot supply a helper", () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "mac-miss-"));
  for (const artifact of [{ expired: true }, { name: inputs.key + "-other" }, { workflow_run: null }]) {
    assert.equal(restoreMacHelper(inputs, repository, root.path, fixture({ artifact })), undefined);
  }
  for (const producer of [{ event: "pull_request" }, { event: "workflow_dispatch" }, { head_branch: "topic" },
    { conclusion: "failure" }, { conclusion: null }, { head_sha: "b".repeat(40) }, { path: "other.yml" },
    { head_repository: { full_name: "fork/fabric" } }, { repository: { full_name: "other/fabric" } }]) {
    assert.equal(restoreMacHelper(inputs, repository, root.path, fixture({ producer })), undefined);
  }
  assert.equal(existsSync(join(root.path, directory)), false);
});

test("a run that names main cannot supply a helper unless its commit is on the main branch", () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "mac-ancestry-"));
  const restore = changes => restoreMacHelper(inputs, repository, root.path, fixture(changes));
  assert.equal(restore({ mergeBase: "d".repeat(40) }), undefined);
  // An answer that settles nothing throws, and the caller then builds on macOS.
  assert.throws(() => restore({ mergeBase: null, mainTip: {} }));
  const answer = fixture();
  assert.throws(() => restoreMacHelper(inputs, repository, root.path, path => {
    if (path.includes("/compare/")) throw new Error("HTTP 404");
    return answer(path);
  }), /HTTP 404/);
  assert.equal(existsSync(join(root.path, directory)), false);
});

test("corrupt archives, wrong filenames and stale source or binary digests never stage bytes", () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "mac-invalid-"));
  const restore = changes => restoreMacHelper(inputs, repository, root.path, fixture(changes));
  assert.throws(() => restore({ artifact: { digest: "sha256:" + sha256("tampered") } }), /archive digest/);
  for (const manifest of [{ file: "other" }, { sha256: sha256("other") }, { source: sha256("stale") }]) {
    assert.throws(() => restore({ manifest }), /Invalid macOS helper/);
  }
  assert.equal(existsSync(join(root.path, directory)), false);
});
