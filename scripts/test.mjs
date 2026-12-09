import { spawnSync } from "node:child_process";
import { globSync } from "node:fs";
import { nodeFiles } from "../test/rstest/node-files.mjs";

const files = globSync(["test/**/*.test.*", "packages/*/test/**/*.test.*"], {
  exclude: [...nodeFiles, "test/rstest/**/*.test.*"],
}).sort();

for (const args of [["--test", ...files], ["node_modules/@rstest/core/bin/rstest.js", "run"]]) {
  const { status, error, signal } = spawnSync(process.execPath, args, { stdio: "inherit" });
  if (error) throw error;
  if (signal) {
    console.error(`Test runner exited on ${signal}`);
    process.exitCode = 1;
  } else if (status !== 0) {
    process.exitCode = status ?? 1;
  }
}
