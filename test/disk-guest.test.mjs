import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { inGuestRoot, mountGuestDisk } from "../demos/fabric/disk-guest.mjs";
import { setupAt } from "../demos/fabric/cargo-guest.mjs";

test("guest disk helpers preserve literal paths, environment values and scripts", t => {
  const temporary = mkdtempSync(join(tmpdir(), "fabric-disk-shell-")), log = join(temporary, "calls.jsonl");
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const bin = join(temporary, "bin");
  mkdirSync(bin);
  for (const name of ["mkdir", "mount", "cp", "rm", "chroot"]) {
    writeFileSync(join(bin, name), `#!${process.execPath}\n` +
      `require("node:fs").appendFileSync(process.env.SHELL_LOG, JSON.stringify([${JSON.stringify(name)}, ...process.argv.slice(2)]) + "\\n");\n`, { mode: 0o755 });
  }
  const marker = join(temporary, "should-not-exist"), root = `/a root's $(touch ${marker})`, device = "/dev/a disk; echo altered";
  const script = "printf '%s\\n' \"$VALUE\"", value = "$(echo literal) ' ;";
  const run = command => {
    writeFileSync(log, "");
    const result = spawnSync("sh", ["-ec", command, "setup", "disk"], { encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, SHELL_LOG: log } });
    assert.equal(result.status, 0, result.stderr);
    return readFileSync(log, "utf8").trim().split("\n").map(JSON.parse);
  };
  const mounts = run(mountGuestDisk({ root, device }));
  assert.deepEqual(mounts[1], ["mount", "-t", "ext4", device, root]);
  assert.deepEqual(mounts.at(-1), ["cp", "/tmp/pin", `${root}/pin/pin`]);
  const setup = run(setupAt(device, root));
  assert.deepEqual(setup.at(-2), ["rm", "-rf", `${root}/work/tgt`]);
  assert.deepEqual(setup.at(-1), ["mkdir", "-p", `${root}/work/tgt`]);
  assert.deepEqual(run(inGuestRoot(script, { VALUE: value }, "", root)), [
    ["chroot", root, "/usr/bin/env", `VALUE=${value}`, "/bin/sh", "-ec", script],
  ]);
  assert.equal(existsSync(marker), false);
});
