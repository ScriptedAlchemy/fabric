import { defineConfig } from "@rsbuild/core";
import { fabricConfig } from "../../../rsbuild.config.mjs";

export default defineConfig(() => fabricConfig({
  nodeExposes: { "./snapshots": "./demos/consumer/release/src/snapshots.js" },
  define: { __FABRIC_RELEASE_LABEL__: JSON.stringify("B") },
}));
