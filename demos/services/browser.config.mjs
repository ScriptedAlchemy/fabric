import { defineConfig } from "@rsbuild/core";

export default defineConfig({
  source: { entry: { index: "./demos/services/browser.mjs" } },
  output: { distPath: { root: process.env.CONSUMER_DIST } },
});
