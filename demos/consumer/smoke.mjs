// Regression for a clean consuming bundler: build the consumer against an HTTP
// remote on another origin, run its Node bundle and open its page in Chromium,
// and check that both guests load their assets from the remote origin.
//   npm run test:consumer
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { launchChromium } from "./chromium.mjs";
import { createRsbuild, loadConfig } from "@rsbuild/core";
import { serve } from "@fabric/provider/serve";

const build = process.env.UNKERNEL_BUILD_DIR ?? process.argv[2];
if (!build) throw new Error("Usage: npm test -- /path/to/fabric/build");
const exec = promisify(execFile);
const cwd = import.meta.dirname;
const fetched = new Set();
const out = await mkdtemp(join(cwd, ".consumer-smoke-"));
let remote, browser, site;
try {
  remote = await serve(build, { onAsset: path => fetched.add(path) });
  process.env.UNKERNEL_REMOTE_ORIGIN = remote.origin;
  process.env.CONSUMER_DIST = out;
  const [code, signal] = await once(spawn("npm", ["run", "build"], { cwd, stdio: "inherit" }), "exit");
  assert.equal(code, 0, `consumer build exited with ${signal ?? code}`);
  assert.ok(fetched.has("/web/@mf-types.zip"), "the browser consumer fetched the generated types");
  await access(join(cwd, "@mf-types/unkernel_remote/filesystem.d.ts"));

  const { stdout } = await exec(process.execPath, [join(out, "node/index.js")], { cwd: out });
  const node = JSON.parse(stdout);
  assert.equal(node.here.exitCode, 0);
  assert.equal(node.here.stdout, "aarch64\n2\n");
  console.log(`Node consumer: ${JSON.stringify(node)}`);

  browser = await launchChromium();
  if (browser) {
    // Browser: the built page on its own origin (localhost vs the remote's 127.0.0.1).
    const { content: config } = await loadConfig({ cwd, command: "preview" });
    const preview = await createRsbuild({
      cwd, environment: ["web"], config: { ...config, server: { ...config.server, port: 0 } },
    });
    const { server, port } = await preview.preview();
    site = server;
    const page = await browser.newPage();
    page.on("pageerror", error => console.error(`[page] ${error.message}`));
    await page.goto(`http://localhost:${port}/`);
    await page.waitForFunction(() => window.fabricResults?.done || window.fabricResults?.error, null, { timeout: 900_000 });
    const results = await page.evaluate(() => window.fabricResults);
    console.log(`Browser consumer: ${JSON.stringify(results)}`);
    assert.equal(results.error, undefined);
    assert.equal(results.here.exitCode, 0);
    assert.equal(results.here.stdout, "aarch64\n2\n");
    assert.equal(results.here.placement.hosts[0].name, "browser");
  } else {
    console.log("﹣ Chromium consumer demo # needs Chromium");
  }
  for (const target of browser ? ["node", "web"] : ["node"]) {
    assert.ok(fetched.has(`/${target}/remoteEntry.js`), `missing ${target} remote entry request`);
    assert.ok(fetched.has(`/${target}/unkernel-smp.wasm.gz`) || fetched.has(`/${target}/unkernel.wasm`),
      `missing ${target} kernel request`);
  }
  console.log(`Remote origin served: ${[...fetched].sort().join(", ")}`);

  const runtime = await exec(process.execPath, [join(cwd, "node.mjs"), `${remote.origin}/node/mf-manifest.json`], { cwd: out });
  const { exitCode, stdout: linux } = JSON.parse(runtime.stdout);
  assert.equal(exitCode, 0);
  assert.equal(linux, "aarch64\n2\n");
} finally {
  await browser?.close();
  await site?.close();
  await remote?.close();
  await rm(out, { recursive: true, force: true });
}
