import { createRequire } from "node:module";
import { resolve } from "node:path";
import { mergeRsbuildConfig } from "@rsbuild/core";

const require = createRequire(import.meta.url);
process.env.UNKERNEL_REMOTE_NAME = "omarchy_installer";
process.env.UNKERNEL_STARTUP_FILE = resolve("demos/omarchy/startup.mjs");
process.env.UNKERNEL_BUILD_DIR ??= "build/omarchy";
const { default: remote } = await import("../../rsbuild.config.mjs");
export default mergeRsbuildConfig(remote, {
  environments: { web: { output: {
    copy: ["virgl.mjs", "virgl.wasm"].map(to => ({ from: require.resolve("unkernel/" + to), to })),
  } } },
  tools: { rspack(config) {
    config.module.rules.push({ test: /desktop-session\.sh$/, type: "asset/source" });
  } },
});
