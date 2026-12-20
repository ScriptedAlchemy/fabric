import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { mainModule } from "../src/build-dir.ts";
import { padding, tarEntry, zeros } from "../src/group-root.ts";
import { readLocalRoot, rootArchiveArchitecture } from "../src/root-architecture.ts";
import { hostArchitecture } from "../src/run.ts";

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
  assert.equal(await rootArchiveArchitecture(arm), "arm64");
  assert.equal(await rootArchiveArchitecture(intel), "amd64");
  assert.equal(await rootArchiveArchitecture(none), undefined);

  const plan = (...args) => spawnSync(process.execPath, [mainModule, "run", "--dry-run", "--no-project", ...args, "--", "true"],
    { cwd: root, encoding: "utf8", env: { ...process.env, FABRIC_HOME: join(root, "state") } });
  const conflict = plan("--preset", "fleet", "--root", intel, "--platform", "linux/arm64");
  assert.equal(conflict.status, 2);
  assert.match(conflict.stderr, /holds linux\/amd64 programs, which cannot run as linux\/arm64/);
  const foreign = hostArchitecture === "arm64" ? intel : arm;
  const local = plan("--local", "--root", foreign);
  assert.equal(local.status, 2);
  assert.match(local.stderr, /A local native VM runs linux\/.* Use --preset fleet/);
  assert.equal(plan("--preset", "fleet", "--root", arm).status, 0);
  assert.equal(plan("--preset", "fleet", "--root", none, "--platform", "linux/amd64").status, 0);
});

test("a single fleet guest refuses oversized arguments before checking the archive or recording a job", async t => {
  const dir = await mkdtemp(join(tmpdir(), "fabric-argv-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "arm.tar"), archive([["bin/sh", 0o755, elf(183)]]));
  const call = (...args) => spawnSync(process.execPath, [mainModule, ...args], {
    cwd: dir, encoding: "utf8", env: { ...process.env, FABRIC_HOME: dir },
  });
  const fleet = ["--preset", "fleet", "--no-project"];
  const limit = "private-input".padEnd(65_536, "x");
  const over = limit + "x";
  for (const command of [["run"], ["run", "--dry-run"], ["submit"]]) {
    const result = call(...command, ...fleet, "--root", "arm.tar", "--platform", "linux/amd64",
      "--", "sh", "-c", "true", "p", "a", "b", "c", over);
    assert.ifError(result.error);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /Argument 7.*65537.*65536.*fabric run --stdin/);
    assert.doesNotMatch(result.stderr, /private-input|Preparing guest root|fabric: job/);
  }
  const executable = call("run", ...fleet, "--", over);
  assert.equal(executable.status, 2);
  assert.match(executable.stderr, /Executable.*65537.*65536/);
  assert.doesNotMatch(executable.stderr, /private-input|--stdin/);
  assert.deepEqual(await readdir(dir), ["arm.tar"]);
  assert.equal(call("run", "--dry-run", ...fleet, "--", "true", limit).status, 0);
  assert.equal(call("run", "--dry-run", "--no-project", "--local", "--", "true", over).status, 0);
  assert.equal(call("run", "--dry-run", "--no-project", "--distributed", "--", "true", over).status, 0);
});

test("local root inspection returns the size for placement and the digest for staging", async t => {
  const dir = await mkdtemp(join(tmpdir(), "fabric-root-read-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "root.tar");
  const data = archive([["bin/sh", 0o755, elf(183)]]);
  await writeFile(file, data);
  const deadline = performance.now() + 60_000;
  assert.deepEqual(await readLocalRoot(file, deadline, t.signal), { architecture: "arm64", bytes: data.length });
  const root = await readLocalRoot(file, deadline, t.signal, join(dir, "digests"));
  assert.equal(root.archiveBytes, data.length);
  assert.match(root.sha256, /^[0-9a-f]{64}$/);
  await assert.rejects(readLocalRoot(file, performance.now(), t.signal), /deadline elapsed reading local --root.*No guest/);
  const stop = new AbortController();
  const reading = readLocalRoot(file, deadline, stop.signal);
  stop.abort(new Error("stop before submission"));
  await assert.rejects(reading, /stop before submission/);
});

test("a stalled root reader cannot keep the CLI alive past the admission deadline", async t => {
  const dir = await mkdtemp(join(tmpdir(), "fabric-root-blocked-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stall = join(dir, "stall.cjs");
  await writeFile(stall, 'if (process.send) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); }');
  const result = spawnSync(process.execPath, [mainModule, "run", "--dry-run", "--no-project", "--preset", "fleet",
    "--deadline", "250ms", "--root", "input.tar", "--", "true"], {
    cwd: dir, encoding: "utf8", timeout: 30_000, env: { ...process.env, NODE_OPTIONS: `--require="${stall}"`, FABRIC_HOME: join(dir, "state") },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /deadline elapsed reading local --root input.tar.*No guest was submitted/);
});
