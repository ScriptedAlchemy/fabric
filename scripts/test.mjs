import { spawnSync } from "node:child_process";
import { globSync } from "node:fs";
import { readCurrentNativeImage } from "../test/native-image-check.mjs";

readCurrentNativeImage();

// These vendored host-runtime suites use only in-process streams, small buffers and temporary files.
// Keep them explicit: the rest of the subtree also has tests that need built kernels and hardware.
const files = [
  ...globSync(["test/**/*.test.*", "packages/*/test/**/*.test.*"], { exclude: ["test/rstest/**"] }),
  "third_party/unkernel/test/9p.test.ts",
  "third_party/unkernel/test/disk-lifecycle.test.ts",
  "third_party/unkernel/test/output.test.ts",
  "third_party/unkernel/test/snapshot.test.ts",
].sort();

for (const args of [["--test", "--test-reporter=spec", ...files], ["node_modules/@rstest/core/bin/rstest.js", "run"]]) {
  const { status, error, signal } = spawnSync(process.execPath, args, { stdio: "inherit" });
  if (error) throw error;
  if (signal) {
    console.error(`Test runner exited on ${signal}`);
    process.exitCode = 1;
  } else if (status !== 0) {
    process.exitCode = status ?? 1;
  }
}
