import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chownSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { prepareSparseCheckout } from "../demos/cluster/rspack-learning.mjs";

test("prepared Rspack checkout is read-only and repairs stale sparse membership", { skip: process.platform === "win32" }, t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "rspack-checkout-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const cwd = path.join(tmp, "rspack");
  mkdirSync(cwd);
  const synced = path.join(tmp, "synced");
  writeFileSync(path.join(tmp, "sync"), '#!/bin/sh\ntouch "$SYNC_LOG"\n', { mode: 0o755 });
  // Under a git hook GIT_DIR and GIT_INDEX_FILE name the enclosing repository;
  // inherited, they would make every command below act on it instead of the fixture.
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const env = { ...inherited, HOME: tmp, PATH: tmp + ":" + process.env.PATH, SYNC_LOG: synced,
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: cwd, GIT_TEST_ASSUME_DIFFERENT_OWNER: "1", LANG: "C" };
  const git = (...args) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "fixture@example.invalid");
  git("config", "user.name", "fixture");
  for (const dir of ["crates/pkg", ".cargo", "scripts", "xtask", "unrelated"]) {
    mkdirSync(path.join(cwd, dir), { recursive: true });
    writeFileSync(path.join(cwd, dir, "file"), "tracked");
  }
  const manifest = path.join(cwd, "Cargo.toml");
  writeFileSync(manifest, "[workspace]\n");
  git("add", ".");
  git("commit", "-qm", "first");
  const revision = git("rev-parse", "HEAD");
  if (process.getuid?.() === 0) {
    chownSync(cwd, 12015, 12015);
    chownSync(path.join(cwd, ".git"), 12015, 12015);
    delete env.GIT_TEST_ASSUME_DIFFERENT_OWNER;
  }
  const denied = spawnSync("git", ["status"], { cwd, env: { ...env, GIT_CONFIG_COUNT: "0" }, encoding: "utf8" });
  assert.match(denied.stderr, /dubious ownership/);
  const run = (repairs, status = 0) => {
    rmSync(synced, { force: true });
    const result = spawnSync("sh", ["-ec", prepareSparseCheckout, "sh", revision], { cwd, env, encoding: "utf8" });
    assert.equal(result.status, status, result.stderr);
    assert.equal(existsSync(synced), repairs && status === 0);
    if (status === 0) assert.equal(result.stdout.trim().split("\n").at(-1), revision);
  };
  run(true);
  const index = path.join(cwd, ".git", "index");
  const before = statSync(index, { bigint: true }).mtimeNs;
  run(false);
  assert.equal(statSync(index, { bigint: true }).mtimeNs, before);
  assert.equal(existsSync(path.join(cwd, "unrelated", "file")), false);
  git("switch", "-q", "main");
  run(true);
  assert.equal(spawnSync("git", ["symbolic-ref", "-q", "HEAD"], { cwd, env }).status, 1);
  git("sparse-checkout", "set", "crates");
  run(true);
  assert.equal(readFileSync(path.join(cwd, "scripts", "file"), "utf8"), "tracked");
  git("update-index", "--skip-worktree", "crates/pkg/file");
  rmSync(path.join(cwd, "crates/pkg/file"));
  run(true);
  assert.equal(readFileSync(path.join(cwd, "crates/pkg/file"), "utf8"), "tracked");
  rmSync(path.join(cwd, "scripts", "file"));
  run(true, 1);
  assert.equal(existsSync(path.join(cwd, "scripts", "file")), false);
  git("restore", "scripts/file");
  writeFileSync(manifest, "local edit\n");
  run(false, 1);
  assert.equal(readFileSync(manifest, "utf8"), "local edit\n");
  git("update-index", "--assume-unchanged", "Cargo.toml");
  run(false, 1);
  git("update-index", "--no-assume-unchanged", "Cargo.toml");
  git("restore", "Cargo.toml");
  run(false);
  git("switch", "-q", "main");
  writeFileSync(manifest, "second\n");
  git("commit", "-qam", "second");
  writeFileSync(manifest, "local edit\n");
  run(true, 1);
  assert.equal(readFileSync(manifest, "utf8"), "local edit\n");
  git("restore", "Cargo.toml");
  run(true);
  assert.equal(readFileSync(manifest, "utf8"), "[workspace]\n");
});
