// Regression for a clean consuming bundler: build the consumer against an HTTP
// remote on another origin, run its Node bundle and open its page in Chromium,
// and print what ran where. With FABRIC_PROVIDER and FABRIC_TOKEN, both also
// run a job on that provider; the page cancels a second one. The provider must
// allow this page's origin (http://localhost:3300 by default).
//   npm run test:consumer
//   FABRIC_PROVIDER=https://host:7700 FABRIC_TOKEN=... FABRIC_HOSTS=2 npm run test:consumer
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { chromium } from "playwright";
import { serve } from "../../federation/serve.mjs";

const root = resolve(new URL("../..", import.meta.url).pathname);
const fetched = new Set();
const remote = await serve(process.env.UNKERNEL_BUILD_DIR ?? join(root, "dist"), { onAsset: path => fetched.add(path) });
const out = await mkdtemp(join(tmpdir(), "uk-consumer-"));
const port = Number(process.env.PORT ?? 3300);
const { FABRIC_PROVIDER: provider, FABRIC_TOKEN: token, FABRIC_HOSTS: hosts = "1" } = process.env;
let browser, site;
try {
  execFileSync(process.execPath, [join(root, "node_modules/@rsbuild/core/bin/rsbuild.js"), "build", "-c", "demos/consumer/rsbuild.config.mjs"],
    { cwd: root, stdio: ["ignore", "ignore", "inherit"], env: { ...process.env, UNKERNEL_REMOTE_ORIGIN: remote.origin, CONSUMER_DIST: out } });

  // Node: the built bundle, run from an unrelated directory.
  const { stdout } = await promisify(execFile)(process.execPath, [join(out, "node/index.js")], { cwd: tmpdir() });
  const node = JSON.parse(stdout);
  assert.equal(node.here.stdout, "aarch64\n2\n");
  console.log(`Node consumer: ${JSON.stringify(node)}`);

  // Browser: the built page on its own origin (localhost vs the remote's 127.0.0.1).
  const types = { ".html": "text/html", ".js": "text/javascript", ".json": "application/json" };
  site = createServer(async (request, response) => {
    const path = resolve(out, "web", `.${new URL(request.url, "http://x").pathname.replace(/\/$/, "/index.html")}`);
    try {
      if (!path.startsWith(join(out, "web") + sep)) throw new Error("outside");
      response.writeHead(200, { "content-type": types[extname(path)] ?? "application/octet-stream",
        "cross-origin-opener-policy": "same-origin", "cross-origin-embedder-policy": "require-corp" }).end(await readFile(path));
    } catch { response.writeHead(404).end(); }
  });
  site.listen(port, "localhost");
  await once(site, "listening");
  const query = provider ? `?provider=${encodeURIComponent(provider)}&hosts=${hosts}#token=${encodeURIComponent(token)}` : "";
  browser = await chromium.launch();
  // A self-signed provider certificate is trusted for this check only.
  const page = await (await browser.newContext({ ignoreHTTPSErrors: Boolean(process.env.FABRIC_INSECURE_TLS) })).newPage();
  page.on("pageerror", error => console.error(`[page] ${error.message}`));
  await page.goto(`http://localhost:${port}/${query}`);
  await page.waitForFunction(() => window.fabricResults?.done || window.fabricResults?.error, null, { timeout: 900_000 });
  const results = await page.evaluate(() => window.fabricResults);
  console.log(`Browser consumer: ${JSON.stringify(results)}`);
  assert.equal(results.error, undefined);
  assert.equal(results.here.stdout, "aarch64\n2\n");
  assert.equal(results.here.placement.hosts[0].name, "browser");
  if (provider) {
    assert.equal(results.provider.placement.hosts.length, Number(hosts));
    assert.equal(results.cancelled, "AbortError");
    assert.equal(results.activeAfterCancel, 0);
  }
  // Both consumers ask for two CPUs, so each fetches the SMP kernel: the prepared archive when the build made one.
  const build = process.env.UNKERNEL_BUILD_DIR ?? join(root, "dist");
  for (const target of ["node", "web"]) {
    const kernel = existsSync(join(build, target, "unkernel-smp.wasm.gz")) ? "unkernel-smp.wasm.gz" : "unkernel.wasm";
    for (const asset of [`/${target}/remoteEntry.js`, `/${target}/${kernel}`]) {
      assert.ok(fetched.has(asset), `the consumers did not fetch ${asset} from the remote origin`);
    }
  }
  console.log(`Remote origin served: ${[...fetched].sort().join(", ")}`);
} finally {
  await browser?.close();
  site?.close();
  await remote.close();
  await rm(out, { recursive: true, force: true });
}
