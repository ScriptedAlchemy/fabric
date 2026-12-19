import "./private-home.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const script = file => fileURLToPath(new URL("../scripts/" + file, import.meta.url));

test("the mount benchmark refuses the resolved export destination before writing or starting anything",
  { skip: process.platform !== "linux" && "needs Linux tmpfs" }, async t => {
    const root = await mkdtemp(join(tmpdir(), "export-destination-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const memory = await mkdtemp("/dev/shm/export-destination-");
    t.after(() => rm(memory, { recursive: true, force: true }));
    const destination = join(root, "export");
    await symlink(memory, destination);
    const bin = join(root, "bin");
    await mkdir(bin);
    for (const command of ["cc", "ssh"]) {
      await writeFile(join(bin, command), "#!/bin/sh\necho unexpected-launch >&2\nexit 8\n", { mode: 0o755 });
    }
    for (const [cwd, args] of [[root, ["--directory", destination]],
      [root, ["--directory", destination, "--runner-id", "fixture", "--runner-ssh", "fixture-peer"]], [memory, []]]) {
      const result = await exec(process.execPath, [script("export-mount-bench.mjs"), ...args],
        { cwd, env: { ...process.env, FABRIC_HOME: join(root, "home"), PATH: bin + ":" + process.env.PATH } }).catch(error => error);
      assert.equal(result.code, 1, result.stderr);
      assert.ok(result.stderr.includes(memory + " is on tmpfs"), result.stderr);
      assert.doesNotMatch(result.stderr, /unexpected-launch/);
      assert.deepEqual(await readdir(memory), []);
      assert.deepEqual((await readdir(root)).sort(), ["bin", "export"]);
    }
  });

test("the export matrix removes its staged files when guest setup fails", async t => {
  const root = await mkdtemp(join(tmpdir(), "matrix-staging-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const result = await exec(process.execPath, [script("shared-export-matrix.mjs"), "wasm", "none"],
    { env: { ...process.env, FABRIC_HOME: root, UNKERNEL_BUILD_DIR: join(root, "missing-build") } }).catch(error => error);
  assert.equal(result.code, 1, result.stderr);
  assert.match(result.stderr, /missing-build.*mf-manifest\.json/);
  assert.deepEqual(await readdir(join(root, "staging", "shared-export-matrix")), []);
});
