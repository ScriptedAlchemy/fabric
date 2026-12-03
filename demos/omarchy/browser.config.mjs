import { resolve } from "node:path";
import { defineConfig } from "@rsbuild/core";

export default defineConfig({
  source: { entry: { index: "./demos/omarchy/browser.mjs" } },
  html: { template: "./demos/omarchy/shell.html" },
  output: { distPath: { root: "build/omarchy-client" } },
  server: {
    host: "127.0.0.1",
    headers: { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" },
    publicDir: { name: resolve(process.env.OMARCHY_REMOTE_DIR ?? "build/omarchy"), copyOnBuild: false },
    proxy: { "/omarchy-4.5.0-aarch64.iso": { target: "https://iso.omarchy.org", changeOrigin: true } },
  },
});
