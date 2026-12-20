import "./private-home.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const script = fileURLToPath(new URL("../scripts/fleet-ci/kernel-inputs.mjs", import.meta.url));
const sourceFiles = [
  "third_party/unkernel/kernel/build.sh",
  "scripts/build-kernel.sh",
  "scripts/build-kernel-common.sh",
  "scripts/extract-userland.mjs",
  "scripts/replace-kwbox.mjs",
];
const pin = { version: "1.0.0", resolved: "https://registry.example/unkernel.tgz", integrity: "sha512-YQ==" };

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "fabric-kernel-inputs-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  const git = (...args) => execFileSync("git", args, { cwd, env });
  const write = (file, contents) => writeFileSync(join(cwd, file), contents);
  const lock = (unkernel, yaml = "2.8.0") => write("package-lock.json", JSON.stringify({
    packages: { "node_modules/unkernel": unkernel, "node_modules/yaml": { version: yaml } },
  }));
  const commit = () => {
    git("add", ".");
    git("-c", "user.name=Fabric Test", "-c", "user.email=test@example.invalid",
      "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null", "commit", "-qm", "fixture");
  };
  git("init", "--quiet", "--template=");
  for (const file of [...sourceFiles, ".github/kernel/inputs"]) {
    mkdirSync(join(cwd, dirname(file)), { recursive: true });
    write(file, "original\n");
  }
  lock(pin);
  commit();

  const run = () => {
    const output = join(cwd, ".git", "kernel-outputs");
    writeFileSync(output, "");
    const result = spawnSync(process.execPath, [script], { cwd, env: { ...env, GITHUB_OUTPUT: output }, encoding: "utf8" });
    assert.equal(result.error, undefined);
    return { ...result, output: readFileSync(output, "utf8") };
  };
  const key = (seed, reason) => {
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    const match = /^digest=([a-f0-9]{64})\nseed=(true|false)\n$/.exec(result.output);
    assert.ok(match, result.output);
    assert.equal(match[2], String(seed), reason);
    return match[1];
  };
  return { write, lock, commit, run, key };
}

test("kernel cache tracks committed kernel inputs and ignores unrelated lockfile changes", t => {
  const { write, lock, commit, key } = fixture(t);
  const digest = key(false);
  write(".github/kernel/inputs", `${digest}\n`);
  lock(undefined);
  assert.equal(key(true), digest, "uncommitted package-lock.json");
  lock(pin, "2.8.1");
  commit();
  assert.equal(key(true, "committed yaml update must keep the seed"), digest);

  for (const [field, value] of Object.entries({ version: "1.1.0", resolved: "https://mirror.example/unkernel.tgz", integrity: "sha512-Yg==" })) {
    lock({ ...pin, [field]: value }, "2.8.1");
    commit();
    assert.notEqual(key(false, field), digest, field);
  }

  lock(pin, "2.8.1");
  for (const file of sourceFiles) {
    write(file, "changed\n");
    commit();
    assert.notEqual(key(false, file), digest, file);
    write(file, "original\n");
  }
});

test("kernel cache emits no key for a missing or incomplete committed unkernel pin", t => {
  const { lock, commit, run } = fixture(t);
  for (const entry of [undefined, ...Object.keys(pin).map(field => ({ ...pin, [field]: undefined }))]) {
    lock(entry);
    commit();
    const result = run();
    assert.equal(result.output, "");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /node_modules\/unkernel/);
  }
});
