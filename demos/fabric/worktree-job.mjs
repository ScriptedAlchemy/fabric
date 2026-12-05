import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  readFileSync,
  mkdirSync,
  existsSync,
  symlinkSync,
  appendFileSync,
  statSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { basename, join } from "node:path";

const [kind, id, phase] = process.argv.slice(2);
assert.ok((/^(rust|t3|trace)-[1-8]$/.test(id) || id === "sentry-1") && id.split("-")[0] === kind);
assert.ok(["cold", "warm", "clean"].includes(phase));
const dir = join("/work", id);
if (phase === "clean") {
  rmSync(dir, { recursive: true, force: true });
  console.log(JSON.stringify({ id, removed: !existsSync(dir) }));
  process.exit(0);
}
if (phase === "cold") mkdirSync(dir);
const env = {
  ...process.env,
  HOME: dir,
  CARGO_NET_OFFLINE: "true",
  CARGO_HOME: join(dir, "cargo"),
  CARGO_TARGET_DIR: join(dir, "target"),
  CARGO_PROFILE_DEV_DEBUG: "0",
  CARGO_INCREMENTAL: "0",
  CARGO_BUILD_JOBS: "5",
  PATH: "/fixture/toolchain/bin:/usr/local/bin:/usr/bin:/bin",
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "safe.directory",
  GIT_CONFIG_VALUE_0: "/fixture/rspack.git",
};
function exec(command, args, cwd = dir, includeStderr = false) {
  const c = spawnSync(command, args, { cwd, env, encoding: "utf8", maxBuffer: 64 << 20 });
  if (c.error) throw c.error;
  if (c.status !== 0)
    throw new Error(
      command + " exited " + c.status + "\n" + c.stderr.slice(-4000) + "\n" + c.stdout.slice(-2000),
    );
  return includeStderr ? c.stdout + c.stderr : c.stdout;
}
const sha = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const start = performance.now();
const revision = "07c8868736de8abeb1706f99b1ad2f2ce4d893e7";
const src = join(dir, "src");
let result;
if (kind === "sentry") {
  const checkout = "/bench/sentry";
  const output = exec("/fixture/node24", [".fabric-measure.mjs", "parallel"], checkout);
  const line = output.split("\n").find(line => line.startsWith("FABRIC_SENTRY_BUILD "));
  assert.ok(line, "Sentry build omitted its compiler and asset proof");
  const built = JSON.parse(line.slice("FABRIC_SENTRY_BUILD ".length));
  assert.equal(built.mode, "parallel");
  assert.equal(built.assets, 8197);
  assert.equal(built.modules, 12592);
  assert.match(built.sha256, /^[a-f0-9]{64}$/);
  result = built;
} else if (kind === "trace") {
  const traceRevision = "ffc09f2da4055d115e47a0f529c2d75cda7dd016";
  if (phase === "cold") {
    exec("git", ["config", "--global", "--add", "safe.directory", "/fixture/trace.git"]);
    exec("git", ["clone", "--depth=1", "--no-checkout", "file:///fixture/trace.git", src]);
    exec("git", ["sparse-checkout", "set", "scripts", "sdks/typescript", ".github"], src);
    exec("git", ["checkout", "--detach", traceRevision], src);
  }
  assert.equal(exec("git", ["rev-parse", "HEAD"], src).trim(), traceRevision);
  const harness = exec("python3", ["-B", "scripts/test-bench-hot-paths.py", "-v"], src, true);
  const cases = [...harness.matchAll(/^(test_\w+) \(/gm)].map(m => m[1]).sort();
  assert.match(harness, /Ran 14 tests in [\d.]+s\s+OK(?:\s|$)/);
  const sha256 = createHash("sha256").update(cases.join("\n")).digest("hex");
  assert.equal(sha256, "c8bf8e9ae33ce8b00894dcf1f7c2807605836fa615d9a26bb244c8b22f9f5213");
  const sdk = exec("node", ["--test", "--test-reporter=tap", "sdks/typescript/scripts/native-packages.test.mjs"], src);
  assert.match(sdk, /ok 1 - native packages cover the release roster and retain the exact addon bytes/);
  assert.match(sdk, /# pass 1\n# fail 0\n# cancelled 0\n# skipped 0/);
  result = { revision: traceRevision, sha256, harnessPassed: cases.length, sdkPassed: 1 };
} else if (kind === "t3") {
  if (phase === "cold") exec("git", ["config", "--global", "--add", "safe.directory", "/opt/t3/source.git"]);
  const output = exec("/opt/t3/run.sh", [src, phase]);
  assert.ok(
    output.includes(
      "T3_OK 8c8e9dfb3650ed2085f17ab4f80a16c2f97d5c73 60/60 7a6e0d1d597c0983a7da011c3c93e32afb22c2ebbe959c66537780c605688023",
    ),
  );
  result = { output: output.split("\n").filter((row) => /T3_OK|T3_PHASE/.test(row)) };
} else {
  const pkg = process.env.BENCH_PACKAGE || "rspack";
  assert.ok(["rspack_error", "rspack_core", "rspack_collections", "rspack"].includes(pkg));
  if (phase === "cold") {
    mkdirSync(env.CARGO_HOME);
    symlinkSync("/fixture/cargo/registry", join(env.CARGO_HOME, "registry"));
    exec("git", [
      "clone",
      "--depth=1",
      "--bare",
      "--upload-pack=git -c safe.directory=/fixture/rspack.git upload-pack",
      "file:///fixture/rspack.git",
      "repo.git",
    ]);
    exec("git", ["--git-dir=repo.git", "worktree", "add", "--detach", "--no-checkout", src, revision]);
    exec("git", ["sparse-checkout", "set", ".cargo", "crates", "scripts", "xtask"], src);
    exec("git", ["checkout", "--detach", revision], src);
    assert.ok(!existsSync(env.CARGO_TARGET_DIR));
  } else {
    appendFileSync(
      join(src, "crates", pkg, "src/lib.rs"),
      "\n#[doc(hidden)] pub const FABRIC_WORKTREE_EDIT: u32 = 1;\n",
    );
  }
  assert.equal(exec("git", ["rev-parse", "HEAD"], src).trim(), revision);
  const prepMs = performance.now() - start;
  const packageId = exec("cargo", ["pkgid", "--locked", "--offline", "-p", pkg], src).trim();
  const records = exec("cargo", ["build", "--offline", "--locked", "--message-format=json", "-p", pkg], src)
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const artifacts = records.filter((x) => x.reason === "compiler-artifact");
  const library = artifacts.find((x) => x.package_id === packageId && x.target.kind.includes("lib"));
  assert.ok(library && !library.fresh);
  const target = library.filenames.find((x) => x.endsWith(".rlib"));
  assert.ok(target.startsWith(env.CARGO_TARGET_DIR + "/") && statSync(target).size > 0);
  const members = exec("ar", ["t", target]).trim().split("\n");
  assert.ok(members.some((name) => name.endsWith(".rmeta")) && members.some((name) => name.endsWith(".o")));
  const digest = sha(target);
  const marker = join(dir, "cold-sha256");
  if (phase === "cold") writeFileSync(marker, digest, { flag: "wx" });
  else {
    assert.notEqual(digest, readFileSync(marker, "utf8"));
    assert.ok(artifacts.some((x) => x.fresh));
  }
  result = {
    revision,
    pkg,
    library: basename(target),
    sha256: digest,
    bytes: statSync(target).size,
    archiveMembers: members.length,
    fresh: artifacts.filter((x) => x.fresh).length,
    built: artifacts.filter((x) => !x.fresh).length,
    prepMs: Math.round(prepMs),
  };
}
console.log(JSON.stringify({ id, kind, phase, ...result, wallMs: Math.round(performance.now() - start) }));
