import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { chromium } from "playwright";
import { serve } from "../../federation/serve.mjs";

const run = promisify(execFile);
const [archiveDirectory] = process.argv.slice(2);
if (!archiveDirectory) throw new Error("Pass the directory containing python.tgz and node.tgz");
const root = await mkdtemp(join(tmpdir(), "federated-services-"));
const servers = [];
let browser;
const origins = {}, expected = {}, files = [];
const rsbuild = resolve("node_modules/@rsbuild/core/bin/rsbuild.js");
try {
  for (const lang of ["python", "node"]) {
    const name = lang + "_service";
    const options = { ...process.env, UNKERNEL_REMOTE_NAME: name, SERVICE_ARCHIVE: resolve(archiveDirectory, lang + ".tgz"),
      UNKERNEL_STARTUP_FILE: resolve("demos/services/startup.mjs"), UNKERNEL_STATE_FILE: "" };
    for (const phase of ["cold", "saved"]) {
      const build = join(root, name, phase);
      await run(process.execPath, [rsbuild, "build", "-c", "demos/services/rsbuild.config.mjs"], {
        env: { ...options, UNKERNEL_BUILD_DIR: build },
      });
      const manifest = join(build, "node/mf-manifest.json");
      if (phase === "cold") {
        await run(process.execPath, ["demos/services/save.mjs", manifest, root, lang]);
        options.UNKERNEL_STATE_FILE = join(root, lang + ".uks");
        expected[lang] = JSON.parse(await readFile(join(root, lang + ".json")));
      } else {
        const host = await serve(build);
        servers.push(host);
        origins[name] = host.origin;
        files.push(pathToFileURL(manifest).href);
      }
    }
  }
  const verifier = join(root, "verifier");
  await run(process.execPath, [rsbuild, "build", "-c", "demos/services/browser.config.mjs"], {
    env: { ...process.env, CONSUMER_DIST: join(verifier, "client") },
  });
  const client = await serve(verifier);
  servers.push(client);
  browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || undefined });
  for (const mode of ["layer", "launch", "resume"]) {
    for (const urls of [files, Object.values(origins).map(origin => origin + "/node/mf-manifest.json")]) {
      const { stdout } = await run(process.execPath, ["demos/services/node.mjs", ...urls, JSON.stringify(expected), mode]);
      console.log("Node", urls === files ? "disk" : "HTTP", mode, stdout.trim());
    }
    const page = await browser.newPage();
    try {
      await page.goto(client.origin);
      await page.waitForFunction(() => typeof globalThis.verifyServices === "function");
      const entries = Object.fromEntries(Object.entries(origins).map(([name, origin]) => [name, origin + "/web/mf-manifest.json"]));
      const results = await page.evaluate(args => globalThis.verifyServices(...args), [entries, expected, mode]);
      assert.equal(results.length, mode === "layer" ? 2 : 4);
      console.log("Chromium HTTP", mode, JSON.stringify(results));
    } finally { await page.close(); }
  }
} finally {
  await browser?.close();
  await Promise.all(servers.map(server => server.close()));
  await rm(root, { recursive: true, force: true });
}
