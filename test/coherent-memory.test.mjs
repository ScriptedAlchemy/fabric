import "./private-home.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

test("coherent pager releases old backing and fences a worker after truncated ownership transfer", {
  skip: process.platform !== "linux" && "requires Linux shmem and userfaultfd headers",
}, (t) => {
  const directory = mkdtempSync(join(tmpdir(), "coherent-pager-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = fileURLToPath(new URL("../native/coherent/pager-test.c", import.meta.url));
  const executable = join(directory, "pager-test");
  const build = spawnSync("cc", [
    "-O2", "-Wall", "-Wextra", "-Werror", source, "-o", executable,
    "-pthread", "-ldl", "-Wl,--wrap=ioctl,--wrap=madvise,--wrap=sendmsg",
  ], { encoding: "utf8", timeout: 30_000 });
  assert.ifError(build.error);
  assert.equal(build.status, 0, build.stderr);
  const run = spawnSync(executable, [], { encoding: "utf8", timeout: 15_000 });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stderr, /ownership receive: Connection reset by peer/);
});
