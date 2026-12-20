import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { watch } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { mainModule } from "../src/build-dir.ts";
import { padding, tarEntry, zeros } from "../src/group-root.ts";

const owner = { uid: 0, gid: 0 };

/** An ELF header for this machine number, as the first bytes of an executable. */
function elf(machine) {
  const header = Buffer.alloc(64);
  header.writeUInt32BE(0x7f454c46, 0);
  header[4] = 2;
  header[5] = 1;
  header.writeUInt16LE(2, 16);
  header.writeUInt16LE(machine, 18);
  return header;
}

function archive(files) {
  const chunks = [];
  for (const [name, mode, data] of files) chunks.push(...tarEntry(name, "0", mode, data.length, owner), data, padding(data.length));
  return Buffer.concat([...chunks, zeros]);
}

test("a root archive's first executable ELF names its platform", async t => {
  const root = await mkdtemp(join(tmpdir(), "fabric-root-arch-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = async (name, files) => {
    const path = join(root, name);
    await writeFile(path, archive(files));
    return path;
  };
  const script = Buffer.from("#!/bin/sh\n");
  const arm = await write("arm.tar", [["etc/motd", 0o644, elf(62)], ["usr/bin/env", 0o755, script], ["usr/bin/sh", 0o755, elf(183)]]);
  const intel = await write("intel.tar", [["usr/lib/x86_64-linux-gnu/libc.so.6", 0o755, elf(62)], ["usr/bin/sh", 0o755, elf(183)]]);
  const none = await write("none.tar", [["data.txt", 0o644, script]]);
  const plan = (...args) => spawnSync(process.execPath, [mainModule, "run", "--dry-run", "--no-project", ...args, "--", "true"],
    { cwd: root, encoding: "utf8", env: { ...process.env, FABRIC_HOME: join(root, "state") } });
  const check = (file, platform) => plan("--preset", "fleet", "--root", file, "--platform", platform).status;
  assert.equal(check(arm, "linux/arm64"), 0);
  assert.equal(check(arm, "linux/amd64"), 2);
  assert.equal(check(intel, "linux/amd64"), 0);
  assert.equal(check(intel, "linux/arm64"), 2);
  assert.equal(check(none, "linux/amd64"), 0);
  assert.equal(check(none, "linux/arm64"), 0);
  const foreign = process.arch === "arm64" ? intel : arm;
  assert.equal(plan("--local", "--root", foreign).status, 2);
  assert.equal(plan("--preset", "fleet", "--root", foreign).status, 0);
});

test("a stalled local archive releases the caller on deadline or Ctrl-C without submitting a job", async t => {
  const dir = await mkdtemp(join(tmpdir(), "fabric-stalled-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "input.tar");
  await writeFile(file, archive([["bin/sh", 0o755, elf(183)]]));
  const stall = join(dir, "stall.cjs");
  await writeFile(stall, `
    const fs = require("node:fs");
    for (const operation of ["stat", "open", "readFile"]) {
      const original = fs.promises[operation];
      fs.promises[operation] = (file, ...args) => {
        if (file === process.env.FABRIC_TEST_BLOCKED_ARCHIVE) {
          if (process.env.FABRIC_TEST_ARCHIVE_READY) fs.writeFileSync(process.env.FABRIC_TEST_ARCHIVE_READY, "");
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
        }
        return original(file, ...args);
      };
    }
    require("node:module").syncBuiltinESMExports();
  `);
  const env = { ...process.env, FABRIC_HOME: join(dir, "state"), NODE_OPTIONS: `--require="${stall}"`, FABRIC_TEST_BLOCKED_ARCHIVE: file };
  const args = [mainModule, "run", "--no-project", "--preset", "fleet", "--root", file];
  const run = (...argv) => spawnSync(process.execPath, [...args, "--deadline", "500ms", "--", "true", ...argv], {
    cwd: dir, encoding: "utf8", timeout: 30_000, env,
  });
  assert.equal(run("x".repeat(65_537)).status, 2);
  const expired = run();
  assert.ifError(expired.error);
  assert.equal(expired.status, 1, expired.stderr);
  assert.equal(expired.stdout, "");
  const watchDir = watch(dir);
  try {
    const child = spawn(process.execPath, [...args, "--", "true"], {
      cwd: dir, env: { ...env, FABRIC_TEST_ARCHIVE_READY: join(dir, "blocked") }, timeout: 30_000,
    });
    watchDir.on("change", (_, name) => {
      if (name === "blocked") {
        watchDir.close();
        child.kill("SIGINT");
      }
    });
    assert.deepEqual(await once(child, "close"), [130, null]);
  } finally {
    watchDir.close();
  }
  const jobs = spawnSync(process.execPath, [mainModule, "ps", "--json"], { cwd: dir, env, encoding: "utf8" });
  assert.equal(jobs.status, 0, jobs.stderr);
  assert.deepEqual(JSON.parse(jobs.stdout), []);
});
