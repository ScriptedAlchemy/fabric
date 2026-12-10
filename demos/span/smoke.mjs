// Run the span demo against two loopback providers and the Node remote served over HTTP.
//   node demos/span/smoke.mjs
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { serve } from "@fabric/provider/serve";
import { buildDir } from "../../packages/cli/src/build-dir.ts";
import { checkNative } from "../../packages/cli/src/local.ts";
import { startLoopbackFleet } from "../../packages/cli/src/loopback-fleet.ts";

const exec = promisify(execFile);
const { signal } = new AbortController();
// Every loopback provider shares this host, so each offers the same backend.
const backend = (await checkNative()).available ? "native-vm" : "wasm";
await using fleet = await startLoopbackFleet(signal);
await fleet.join("fleet-2");
const fetched = new Set();
const remote = await serve(buildDir, { onAsset: path => fetched.add(path) });
try {
  const { stdout, stderr } = await exec(process.execPath, [new URL("span.mjs", import.meta.url).pathname, `${remote.origin}/node/mf-manifest.json`], {
    env: { ...process.env, FABRIC_HOME: fleet.home, BACKEND: backend, PROVIDERS: "fleet-1,fleet-2" }, signal, maxBuffer: 16 * 1024 * 1024,
  });
  process.stdout.write(stdout);
  assert.equal(stderr, "");
  assert.match(stdout, /^span: fleet-1 5 vCPUs aarch64 Linux \S+, fleet-2 5 vCPUs aarch64 Linux \S+$/m);
  const placed = /^40 digests verified; jobs started on other members: (.+)$/m.exec(stdout)?.[1];
  assert.ok(placed, stdout);
  assert.match(placed, /fleet-2 [1-9]\d*/, "the other member started some of the jobs");
  assert.match(stdout, /^second command on the same guests: 5 vCPUs, aarch64$/m);
  for (const asset of ["/node/remoteEntry.js", "/span/manifest.json", "/span/linux-arm64/fabric-span"]) {
    assert.ok(fetched.has(asset), `the consumer fetched ${asset}`);
  }
  console.log(`Span demo passed on ${backend} guests.`);
} finally {
  await remote.close();
}
