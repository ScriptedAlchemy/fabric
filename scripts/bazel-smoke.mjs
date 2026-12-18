import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

function smoke(socket) {
  const bazel = process.env.BAZEL || "bazel";
  const scratch = mkdtempSync(join(tmpdir(), "fabric-bazel-smoke-"));
  try {
    const cwd = join(scratch, "project");
    const registry = join(scratch, "registry");
    const tools = join(scratch, "tools");
    for (const directory of [cwd, registry, tools]) mkdirSync(directory);

    const version = execFileSync(bazel, ["--version"], { cwd, encoding: "utf8" }).trim();
    assert.match(version, /^bazel 9\./, `Expected Bazel 9, got ${version}`);

    // A toolchain-free rule needs no repositories from Bazel's embedded module graph.
    writeFileSync(join(tools, "MODULE.bazel"), 'module(name = "bazel_tools")\n');
    writeFileSync(join(cwd, "MODULE.bazel"), 'module(name = "fabric_smoke")\n');
    writeFileSync(join(cwd, "BUILD.bazel"), `load(":smoke.bzl", "smoke")

platform(name = "smoke_platform")
smoke(name = "smoke", src = "input.txt")
`);
    writeFileSync(join(cwd, "smoke.bzl"), String.raw`def _smoke_impl(ctx):
    result = ctx.actions.declare_file("result.txt")
    copy = ctx.actions.declare_file("copy.txt")
    ctx.actions.run(
        executable = "/bin/sh",
        arguments = [
            "-ec",
            'IFS= read -r value < "$1"; printf "fabric:%s\\n" "$value" > "$2"; printf "%s\\n" "$value" > "$3"',
            "fabric-smoke",
            ctx.file.src.path,
            result.path,
            copy.path,
        ],
        inputs = [ctx.file.src],
        outputs = [result, copy],
        mnemonic = "FabricSmoke",
    )
    return DefaultInfo(files = depset([result, copy]))

smoke = rule(implementation = _smoke_impl, attrs = {"src": attr.label(allow_single_file = True)})
`);
    const input = `${randomUUID()}\n`;
    writeFileSync(join(cwd, "input.txt"), input);

    const endpoint = `unix:${socket}`;
    const passes = [
      { name: "execute", flags: ["--noremote_accept_cached"], runner: "remote", cacheHit: false },
      { name: "cache", flags: ["--remote_accept_cached", "--experimental_remote_require_cached"], runner: "remote cache hit", cacheHit: true },
    ];
    let actionHash;
    for (const { name, flags, runner, cacheHit } of passes) {
      const log = join(scratch, `${name}.json`);
      const bin = join(cwd, `${name}-bin`);
      console.log(`Bazel ${name} pass`);
      execFileSync(bazel, [
        "--batch", "--ignore_all_rc_files", `--output_user_root=${join(scratch, "bazel")}`,
        `--output_base=${join(scratch, name)}`, "build",
        `--registry=${pathToFileURL(registry).href}`, `--override_repository=bazel_tools=${tools}`,
        "--lockfile_mode=off", "--repository_disable_download", `--symlink_prefix=${name}-`,
        "--host_platform=//:smoke_platform", "--platforms=//:smoke_platform",
        `--remote_executor=${endpoint}`, `--remote_cache=${endpoint}`,
        "--spawn_strategy=remote", "--noremote_local_fallback", "--noremote_upload_local_results",
        "--disk_cache=", "--remote_download_outputs=all", `--execution_log_json_file=${log}`,
        ...flags, "//:smoke",
      ], { cwd, stdio: "inherit" });

      // Bazel writes one JSON object per spawn. This target has exactly one spawn.
      const record = JSON.parse(readFileSync(log, "utf8"));
      assert.equal(record.targetLabel, "//:smoke", `${name} pass target`);
      assert.equal(record.mnemonic, "FabricSmoke", `${name} pass mnemonic`);
      assert.equal(record.runner, runner, `${name} pass runner`);
      assert.equal(record.cacheHit, cacheHit, `${name} pass cache hit`);
      assert.equal(record.exitCode, 0, `${name} pass exit code`);
      const hash = record.digest?.hash;
      assert.match(hash ?? "", /^[a-f0-9]{64}$/, `${name} pass action digest`);
      actionHash ??= hash;
      assert.equal(hash, actionHash, `${name} pass action digest`);
      assert.equal(readFileSync(join(bin, "result.txt"), "utf8"), `fabric:${input}`, `${name} pass result.txt`);
      assert.equal(readFileSync(join(bin, "copy.txt"), "utf8"), input, `${name} pass copy.txt`);
    }
    console.log(`Verified remote execution and a remote cache hit for ${actionHash}`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const [socketPath, ...extra] = process.argv.slice(2);
if (socketPath === "--help" && extra.length === 0) {
  console.log("Usage: node scripts/bazel-smoke.mjs <unix-socket-path>\nSet BAZEL to an installed Bazel 9 executable if needed.");
} else {
  try {
    assert.ok(socketPath && extra.length === 0, "Usage: node scripts/bazel-smoke.mjs <unix-socket-path>");
    const socket = resolve(socketPath);
    assert.ok(statSync(socket, { throwIfNoEntry: false })?.isSocket(), `Expected a Unix socket at ${socket}`);
    smoke(socket);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
