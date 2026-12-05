import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { availableParallelism, release, tmpdir } from "node:os";
import { join, relative } from "node:path";

const modes = process.argv.slice(2);
assert.ok(modes.length && modes.every(mode => ["serial", "parallel", "profile-serial", "profile-parallel"].includes(mode)),
  "Pass serial, parallel, profile-serial, or profile-parallel");

const cpus = availableParallelism();
const maxWorkers = Math.max(1, cpus - 1);
const rspackVersion = JSON.parse(readFileSync("node_modules/@rspack/core/package.json")).version;
const output = "src/sentry/static/sentry/dist";
const traces = mkdtempSync(join(tmpdir(), "fabric-sentry-"));
let reference;

function verifyAssets() {
  const files = readdirSync(output, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name !== ".webpack.meta")
    .map(entry => relative(output, join(entry.parentPath, entry.name))).sort();
  assert.ok(files.length > 10, "The application build did not emit its chunks");
  const digest = createHash("sha256");
  for (const file of files) {
    const fileHash = createHash("sha256").update(readFileSync(join(output, file))).digest("hex");
    digest.update(fileHash + " " + file + "\n");
  }
  return { assets: files.length, sha256: digest.digest("hex") };
}

try {
  for (const [index, mode] of modes.entries()) {
    const profile = mode.startsWith("profile-");
    const trace = join(traces, String(index));
    rmSync(output, { recursive: true, force: true });
    const start = performance.now();
    const build = spawnSync(process.execPath,
      ["node_modules/@rsbuild/core/bin/rsbuild.js", "build", "--config", ".fabric-rsbuild.config.mjs"], {
        stdio: ["ignore", "pipe", "inherit"], encoding: "utf8", maxBuffer: 16 << 20, timeout: 360_000,
        env: { ...process.env, NODE_ENV: "production", NODE_OPTIONS: "--max-old-space-size=8192",
          FABRIC_LOADER_PARALLEL: mode.endsWith("parallel") ? "1" : "0",
          FABRIC_LOADER_TRACE: profile ? trace : "", RSPACK_LOADER_WORKER_THREADS: String(maxWorkers) },
      });
    const elapsedSeconds = (performance.now() - start) / 1000;
    if (build.error) throw build.error;
    if (build.status !== 0) {
      process.stderr.write(build.stdout);
      throw new Error(`Sentry build exited with ${build.status ?? build.signal}`);
    }
    const line = build.stdout.split("\n").find(line => line.startsWith("FABRIC_RSPACK "));
    assert.ok(line, "The app compiler did not report its statistics");
    const compiler = JSON.parse(line.slice("FABRIC_RSPACK ".length));
    const assets = verifyAssets();
    reference ??= assets;
    assert.deepEqual(assets, reference, `${mode} changed the emitted assets`);
    const receipt = { mode, elapsedSeconds, ...compiler, ...assets, cpus, maxWorkers, node: process.version,
      rspack: rspackVersion, kernel: release() };
    if (profile) {
      const byLoader = new Map();
      for (const line of readFileSync(trace, "utf8").trim().split("\n")) {
        const { kind, threadId, bytes } = JSON.parse(line);
        const loader = byLoader.get(kind) ?? { calls: 0, inputBytes: 0, threads: new Set() };
        loader.calls++;
        loader.inputBytes += bytes;
        loader.threads.add(threadId);
        byLoader.set(kind, loader);
      }
      receipt.loaders = Object.fromEntries(Array.from(byLoader, ([kind, stats]) =>
        [kind, { ...stats, threads: Array.from(stats.threads).sort((a, b) => a - b) }]));
      for (const { threads } of Object.values(receipt.loaders)) {
        assert.ok(threads.every(id => (id > 0) === mode.endsWith("parallel")), `${mode} used unexpected worker threads`);
      }
    }
    console.log("FABRIC_SENTRY_BUILD " + JSON.stringify(receipt));
  }
} finally {
  rmSync(traces, { recursive: true, force: true });
}
