import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { createInstance } from "@module-federation/enhanced/runtime";
import { createRsbuild } from "@rsbuild/core";
import { chromium } from "playwright";
import { nodeRemotes } from "../federation/node-remotes.mjs";
import { serve } from "../federation/serve.mjs";
import { exerciseComputePool } from "./compute-pool-consumer.mjs";

async function main() {
  const directory = await mkdtemp(join(tmpdir(), "unkernel-compute-pool-"));
  const cleanup = [];
  const remotes = [];
  try {
    const clientDir = join(directory, "host");
    const builder = await createRsbuild({ rsbuildConfig: {
      source: { entry: { index: "./scripts/compute-pool-consumer.mjs" } },
      output: { cleanDistPath: false, distPath: { root: join(clientDir, "client") } },
    } });
    await builder.build();
    const client = await serve(clientDir);
    cleanup.push(() => client.close());
    for (const cpus of [1, 2]) {
      const name = "pool_" + cpus;
      const reservation = createServer().listen(0, "127.0.0.1");
      await once(reservation, "listening");
      const port = reservation.address().port;
      const origin = "http://127.0.0.1:" + port;
      const out = join(directory, name);
      const assets = await serve(out);
      cleanup.push(() => assets.close());
      const manifest = new URL("/node/mf-manifest.json", assets.origin);
      let api;
      try {
        await promisify(execFile)(process.execPath, [resolve("node_modules/@rsbuild/core/bin/rsbuild.js"), "build"], {
          env: { ...process.env, UNKERNEL_REMOTE_NAME: name, UNKERNEL_PROVIDER_URL: origin, UNKERNEL_BUILD_DIR: out },
        });
        const runtime = createInstance({ name: "server_" + name, plugins: [nodeRemotes()],
          remotes: [{ name, entry: manifest.href, type: "script" }] });
        api = await runtime.loadRemote(name + "/provider");
      } finally { await reservation[Symbol.asyncDispose](); }

      const token = randomBytes(20).toString("hex");
      const provider = await api.serve({ remote: manifest.href, token,
        listen: { host: "127.0.0.1", port }, limits: { maxCpus: cpus }, allowOrigins: [client.origin] });
      cleanup.push(() => provider.close());
      let runs = 0;
      provider.server.on("request", request => {
        if (request.method === "POST" && request.url === "/v1/runs") runs++;
      });
      remotes.push({ name, origin, token, assets: assets.origin, runs: () => runs });
    }
    const descriptors = target => remotes.map(({ name, origin, token, assets }) =>
      ({ name, origin, token, entry: assets + "/" + target + "/mf-manifest.json" }));
    const expected = remotes.map(({ name, origin }, i) => {
      const cpus = i + 1;
      return { plan: [{ name, origin, cpus }], guest: { exitCode: 0, stdout: i ? "0-1\n" : "0\n", stderr: "", providers: [{ origin, cpus }] } };
    });
    const expectedCounts = [0, 0];
    function verify(label, result) {
      const failedProvider = remotes.findIndex(remote => remote.origin === result.failedJob.origin);
      assert.ok(failedProvider >= 0);
      assert.equal(result.failedJob.exitCode, 23);
      expectedCounts[failedProvider]++;
      for (const [i, remote] of remotes.entries()) assert.equal(remote.runs(), ++expectedCounts[i]);
      const { failedJob, ...successful } = result;
      assert.deepEqual(successful, { first: expected[0], second: expected[1], removed: true,
        afterRemoval: expected[0].plan, missing: "placement", rejoined: true, afterRejoin: expected[1].plan });
      console.log(label, JSON.stringify(result));
    }
    verify("Node HTTP", await exerciseComputePool(descriptors("node"), "script", [nodeRemotes()]));
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
    cleanup.push(() => browser.close());
    const page = await browser.newPage();
    await page.goto(client.origin);
    await page.waitForFunction(() => typeof window.exerciseComputePool === "function");
    const result = await page.evaluate(remotes => window.exerciseComputePool(remotes, "module"), descriptors("web"));
    verify("Chromium HTTP", result);
  } finally {
    try { for (const close of cleanup.reverse()) await close(); }
    finally { await rm(directory, { force: true, recursive: true }); }
  }
}

if (process.argv[2] === "session") await import("./fabric-serve.mjs");
else await main();
