import "./private-home.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const patches = new URL("../third_party/unkernel/kernel/patches/linux/", import.meta.url);

test("the Wasm Linux patch series supplies reproducible kernel author dates", () => {
  const series = readFileSync(new URL("series", patches), "utf8").trim().split(/\r?\n/);
  for (const name of series) {
    const [header] = readFileSync(new URL(name, patches), "utf8").split(/\r?\n\r?\n/, 1);
    const date = /^Date: (.+ [+-]\d{4})$/m.exec(header)?.[1];
    assert.ok(date && Number.isFinite(Date.parse(date)),
      `${name} needs an explicit author date; git am otherwise uses the time the patch was applied`);
  }
});

test("the Wasm linker builder disables local Git revisions in fresh and warm caches", (t) => {
  const root = mkdtempSync(join(tmpdir(), "wasm-linker-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = new URL("../third_party/unkernel/kernel/", import.meta.url);
  const out = join(root, "vendor/build/lld22");
  const bin = join(root, "bin");
  for (const dir of [out, bin, join(root, "kernel/tools"), join(root, "kernel/patches/llvm"),
    join(root, "vendor/src/llvm22/lld/wasm")]) {
    mkdirSync(dir, { recursive: true });
  }
  for (const file of ["build.sh", "tools/env.sh"]) {
    copyFileSync(new URL(file, source), join(root, "kernel", file));
  }
  // The builder prefers ELF tools over shell wrappers anywhere on PATH.
  // Expose only the utilities the fixture needs, not the host toolchain.
  for (const name of ["cat", "cut", "dirname", "grep", "head", "ln", "mkdir", "od", "sed", "touch", "tr"]) {
    const path = ["/usr/bin", "/bin"].map(dir => join(dir, name)).find(existsSync);
    assert.ok(path, `missing fixture utility: ${name}`);
    symlinkSync(path, join(bin, name));
  }
  writeFileSync(join(root, "kernel/patches/llvm/example.patch"), "Subject: [PATCH] Fixture\n");
  const tools = {
    clang: "echo 'clang version 22'",
    git: `case "$*" in *'log --format=%s '*) echo Fixture ;; *'patch-id --stable'*) echo fixture-id;; esac`,
    realpath: 'printf "%s\\n" "$2"',
    sha256sum: 'if [ -x /usr/bin/sha256sum ]; then exec /usr/bin/sha256sum; else exec /usr/bin/shasum -a 256; fi',
    ninja: 'grep -qx "LLVM_APPEND_VC_REV:BOOL=OFF" "$FIXTURE_OUT/CMakeCache.txt"',
    cmake: `
      for arg; do
        if [ "$arg" = '-DLLVM_APPEND_VC_REV:BOOL=OFF' ]; then
          echo "\${arg#-D}" > "$FIXTURE_OUT/CMakeCache.txt"
          touch "$FIXTURE_OUT/build.ninja"
          echo configured
          exit 0
        fi
      done
      exit 1`,
  };
  for (const name of ["ar", "nm", "objcopy", "objdump", "ranlib", "readelf", "strip"]) {
    tools[`llvm-${name}`] = "exit 1";
  }
  for (const [name, body] of Object.entries(tools)) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  const build = () => execFileSync("/bin/bash", [join(root, "kernel/build.sh"), "toolchain"], {
    encoding: "utf8",
    env: { ...env, JOBS: "1", FIXTURE_OUT: out, PATH: bin },
  }).trim();

  assert.equal(build(), "configured");
  const stamp = join(root, "vendor/toolchain/bin/.llvm-patches");
  assert.match(readFileSync(stamp, "utf8"), /^LLVM_APPEND_VC_REV=OFF\n[a-f0-9]{64}\n$/);
  writeFileSync(join(out, "CMakeCache.txt"), "LLVM_APPEND_VC_REV:BOOL=ON\n");
  assert.equal(build(), "configured");
  assert.equal(build(), "");
});
