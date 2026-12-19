import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const build = fileURLToPath(new URL("../scripts/build-kernel.sh", import.meta.url));

test("kernel builds publish caller-owned output and can reuse it", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "fabric-kernel-output-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const out = join(dir, "output");
  const userland = join(out, "userland");
  const fixture = join(dir, "fixture");
  const files = ["userland/initrd.cpio.gz", "userland/cmdline.txt", "userland/kwdata.kwsparse.gz",
    "unkernel.wasm", "unkernel-memory64.wasm", "unkernel-cpu-online.wasm"];
  mkdirSync(join(fixture, "userland"), { recursive: true });
  for (const file of files) writeFileSync(join(fixture, file), file);
  const fakeDocker = join(dir, "docker");
  writeFileSync(fakeDocker, `#!/usr/bin/env bash
set -euo pipefail
if [ "$CPU_ONLINE" = 1 ]; then
  set -- unkernel-cpu-online.wasm
else
  set -- unkernel.wasm unkernel-memory64.wasm
fi
tar -C "$KERNEL_BUILD_FIXTURE" -cf - userland "$@"
`, { mode: 0o755 });
  const run = (...args) => spawnSync("bash", [build, ...args], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, KERNEL_OUT: out, KERNEL_BUILD_FIXTURE: fixture },
  });
  const expectSuccess = (...args) => {
    const result = run(...args);
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
  };
  const check = (file) => {
    const path = join(out, file);
    assert.ok(readFileSync(path).equals(readFileSync(join(fixture, file))), `published bytes of ${file}`);
    assert.equal(statSync(path).uid, process.getuid());
  };

  expectSuccess();
  const initrd = join(userland, "initrd.cpio.gz");
  writeFileSync(initrd, "previous initramfs");
  chmodSync(initrd, 0o444);
  const existing = join(userland, "keep");
  writeFileSync(existing, "keep these bytes", { mode: 0o640 });
  const mode = statSync(existing).mode;
  const outside = join(dir, "outside");
  writeFileSync(outside, "outside bytes");
  rmSync(join(userland, "cmdline.txt"));
  symlinkSync(outside, join(userland, "cmdline.txt"));
  expectSuccess();
  for (const file of files.slice(0, 5)) check(file);
  expectSuccess("--cpu-online");
  for (const file of files) check(file);
  assert.equal(readFileSync(outside, "utf8"), "outside bytes");
  assert.equal(readFileSync(existing, "utf8"), "keep these bytes");
  assert.equal(statSync(existing).mode, mode);

  const moved = join(dir, "moved");
  mkdirSync(moved);
  rmSync(userland, { recursive: true });
  symlinkSync(moved, userland);
  assert.notEqual(run().status, 0);
  assert.throws(() => statSync(join(moved, "initrd.cpio.gz")), { code: "ENOENT" });

  rmSync(out, { recursive: true });
  symlinkSync(moved, out);
  assert.notEqual(run().status, 0);
  assert.throws(() => statSync(join(moved, "userland")), { code: "ENOENT" });
});

test("a Fabric guest builds both kernels in private scratch without Docker", t => {
  const dir = mkdtempSync(join(tmpdir(), "kernel guest "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const put = (name, content) => {
    const file = join(dir, name);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, content, { mode: 0o755 });
  };
  for (const script of ["build-kernel.sh", "build-kernel-common.sh", "build-kernel-body.sh"]) {
    put("scripts/" + script, readFileSync(new URL("../scripts/" + script, import.meta.url)));
  }
  put("docker", "#!/bin/sh\nexit 12\n");
  put("rsync", '#!/bin/sh\ncp -R "$5/." "$6"\n');
  put("scripts/extract-userland.mjs", `
    import { mkdirSync, writeFileSync } from "node:fs";
    const path = process.argv[3];
    mkdirSync(path);
    for (const name of ["initrd.cpio.gz", "kwdata.kwsparse.gz", "cmdline.txt"]) writeFileSync(path + "/" + name, name);
  `);
  put("scripts/replace-kwbox.mjs", "");
  const source = "third_party/unkernel/";
  put(source + "guest/base/kwbox.sh", 'echo tool > "$1"\n');
  put(source + "kernel/patches/linux/fixture", "patch");
  put(source + "kernel/build.sh", `#!/bin/sh
set -eu
mkdir -p vendor/build/kernel-smp
echo CONFIG_NR_CPUS=4 > vendor/build/kernel-smp/.config
echo "$1" >> stages
`);
  put(source + "kernel/tools/bundle.mjs", `
    import { readFileSync, writeFileSync } from "node:fs";
    writeFileSync(process.argv[process.argv.indexOf("-o") + 1], readFileSync("stages"));
  `);
  const out = join(dir, "output");
  const result = spawnSync("bash", [join(dir, "scripts/build-kernel.sh")], {
    encoding: "utf8", env: { ...process.env, FABRIC_KERNEL_GUEST: "1", KERNEL_OUT: out, PATH: dir + ":" + process.env.PATH },
  });
  assert.equal(result.status, 0, result.stderr);
  for (const kernel of ["unkernel.wasm", "unkernel-memory64.wasm"]) {
    assert.equal(readFileSync(join(out, kernel), "utf8"), "toolchain\nbinaryen\nkernel\nsmp\n");
  }
  assert.deepEqual(readdirSync(out).sort(), ["unkernel-memory64.wasm", "unkernel.wasm", "userland"]);
});
