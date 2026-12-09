import { defineConfig } from "@rstest/core";
import { nodeFiles } from "./test/rstest/node-files.mjs";

export default defineConfig({
  pool: "forks",
  isolate: true,
  reporters: ["default", {
    onTestCaseResult({ name, status, meta }) {
      if (status === "skip" && meta?.skipReason) console.log(`﹣ ${name} # ${meta.skipReason}`);
    },
  }],
  projects: [{
    name: "node",
    include: nodeFiles,
    performance: { buildCache: true },
    testTimeout: 0,
    hookTimeout: 0,
  }],
});
