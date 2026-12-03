import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { measureRspack } from "../demos/cluster/rspack-learning.mjs";

test("Cargo recovery verifies the selected package library and records its warm fingerprint", { skip: process.platform === "win32" }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "rspack-artifact-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  writeFileSync(join(dir, "sync"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const pkg = "css-module-lexer";
  const packageId = "path+file:///work/rspack/crates/css-module-lexer#0.1.0";
  const path = join(dir, "libcss_module_lexer.rlib");
  const body = "fixture rlib\n";
  writeFileSync(path, body);
  const library = { reason: "compiler-artifact", package_id: packageId, target: { name: "css_module_lexer", kind: ["lib"] },
    filenames: [path], fresh: true };
  const wrongPackage = { ...library, package_id: "path+file:///work/rspack/crates/dep#other@1.0.0", filenames: [join(dir, "other.rlib")] };
  const binary = { ...library, target: { name: "css_module_lexer", kind: ["bin"] }, filenames: [join(dir, "css_module_lexer")] };
  async function run(events, checkpoints) {
    const vm = { async spawn(_file, args) {
      let stdout = "", code = 0;
      if (args.at(-1) === pkg) stdout = [packageId, ...events.map(entry => JSON.stringify(entry))].join("\n") + "\n";
      if (args.at(-2) === "sh" && args.at(-1).endsWith(".rlib")) {
        const result = spawnSync("/bin/sh", args.slice(args.indexOf("/bin/sh") + 1), {
          encoding: "utf8", env: { ...process.env, PATH: dir + ":" + process.env.PATH },
        });
        stdout = result.stdout;
        code = result.status;
      }
      return { stdout: new Blob([stdout]).stream(), stderr: new Blob([]).stream(), stdin: { close() {} },
        ended: Promise.resolve({ type: "exit", code }), close() {} };
    } };
    await measureRspack(vm, (phase, detail) => checkpoints.set(phase, detail), { preflight: true });
  }
  const checkpoints = new Map();
  await run([library, wrongPackage, binary], checkpoints);
  assert.deepEqual(checkpoints.get("verify-" + pkg), {
    package: pkg, packageId, revision: "07c8868736de8abeb1706f99b1ad2f2ce4d893e7", path, fresh: true,
    sha256: createHash("sha256").update(body).digest("hex"),
  });
  await assert.rejects(run([wrongPackage, binary], new Map()), /did not report the selected package library/);
  writeFileSync(path, "");
  const failed = new Map();
  await assert.rejects(run([library], failed), /verify-css-module-lexer/);
  assert.equal(failed.has("verify-" + pkg), false);
});
