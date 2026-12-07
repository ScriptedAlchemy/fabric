import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { mergeRsbuildConfig } from "@rsbuild/core";
import { fabricConfig } from "../../rsbuild.config.mjs";

const name = process.env.UNKERNEL_REMOTE_NAME;
if (!["python_service", "node_service"].includes(name)) throw new Error("Choose python_service or node_service");
const python = name === "python_service";
const archive = realpathSync(process.env.SERVICE_ARCHIVE);

export default mergeRsbuildConfig(fabricConfig(), {
  resolve: { alias: {
    "#service-archive": archive,
    "#service-script": resolve("demos/services", python ? "python.py" : "node.cjs"),
  } },
  source: { define: { __PYTHON_SERVICE__: JSON.stringify(python) } },
  tools: { rspack(config) {
    config.module.rules.push(
      { include: [archive], type: "asset/resource", generator: { filename: "layers/[contenthash].tgz", publicPath: "" } },
      { resourceQuery: /^\?guest-script$/, type: "asset/source" },
    );
  } },
});
