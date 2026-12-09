import { randomUUID } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { federation } from "@module-federation/rstest";
import { defineConfig } from "@rstest/core";
import { chromium } from "playwright";
import { nodeFiles } from "./test/rstest/node-files.mjs";

const require = createRequire(import.meta.url);
const executablePath = process.env.CHROMIUM_EXECUTABLE;
const hasKernel = existsSync(process.env.UNKERNEL_KERNEL_FILE ?? "build/unkernel.wasm");
async function canLaunchChromium() {
  if (!hasKernel) return false;
  try {
    const browser = await chromium.launch({ executablePath });
    await browser.close();
    return true;
  } catch (error) {
    if (error.message.includes("Executable doesn't exist at")) return false;
    throw error;
  }
}
const globalSetup = "./test/rstest/setup-federation.mjs";

export default defineConfig(async () => {
  const buildDirectory = join(tmpdir(), `fabric-rstest-${randomUUID()}`);
  const buildSource = { define: { __FABRIC_RSTEST_DIRECTORY__: JSON.stringify(buildDirectory) } };
  const hasChromium = await canLaunchChromium();
  return {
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
    }, {
      name: "federation",
      include: ["test/rstest/federation-{disk,http}.test.ts"],
      globalSetup,
      source: buildSource,
      testTimeout: 0,
      plugins: [federation({
        name: "fabric_rstest",
        remotes: { unkernel_remote: "unkernel_remote@http://127.0.0.1:0/node/mf-manifest.json" },
        runtimePlugins: [require.resolve("./packages/client/src/node-remotes.ts")],
      })],
      tools: {
        rspack(config) {
          config.module.parser ??= {};
          config.module.parser.javascript = { ...config.module.parser.javascript, importDynamic: true };
        },
      },
    }, {
      name: "browser",
      include: ["test/rstest/federation-browser.test.ts"],
      source: {
        define: {
          ...buildSource.define,
          __FABRIC_RSTEST_BROWSER_SKIP__: JSON.stringify(!hasKernel ? "needs a built Wasm kernel" : !hasChromium && "needs Chromium"),
        },
      },
      testTimeout: 0,
      ...(hasChromium && {
        globalSetup,
        browser: {
          enabled: true,
          provider: "playwright",
          headless: true,
          providerOptions: { launch: { executablePath } },
        },
        plugins: [{
          name: "fabric:cross-origin-isolation",
          setup(api) {
            api.modifyRsbuildConfig(config => {
              config.server ??= {};
              config.server.headers = {
                ...config.server.headers,
                "Cross-Origin-Opener-Policy": "same-origin",
                "Cross-Origin-Embedder-Policy": "require-corp",
              };
              config.server.setup = ({ server }) => {
                server.middlewares.use("/disk-worker.js", (_request, response, next) => {
                  const worker = createReadStream(join(buildDirectory, "client/disk-worker.js"));
                  worker.once("error", next);
                  response.setHeader("Content-Type", "text/javascript");
                  worker.pipe(response);
                });
              };
            });
          },
        }],
      }),
    }],
  };
});
