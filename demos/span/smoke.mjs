// Run the span demo against two loopback providers and the Node remote served over HTTP.
//   node demos/span/smoke.mjs
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { availableParallelism } from "node:os";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { serve } from "@fabric/provider/serve";
import { buildDir } from "../../packages/cli/src/build-dir.ts";
import { startLoopbackFleet } from "../../packages/cli/src/loopback-fleet.ts";

const exec = promisify(execFile);
const cpus = Math.min(5, availableParallelism());
const { signal } = new AbortController();
await using fleet = await startLoopbackFleet(signal);
await fleet.join("fleet-2");
const fetched = new Set();
const remote = await serve(buildDir, { onAsset: path => fetched.add(path) });
try {
  const { stdout, stderr } = await exec(process.execPath, [fileURLToPath(new URL("span.mjs", import.meta.url)), `${remote.origin}/node/mf-manifest.json`], {
    env: { ...process.env, FABRIC_HOME: fleet.home, PROVIDERS: "fleet-1,fleet-2", SPAN_CPUS: String(cpus) }, signal, maxBuffer: 16 * 1024 * 1024,
  });
  process.stdout.write(stdout);
  assert.equal(stderr, "");
  assert.match(stdout, new RegExp(String.raw`^span: fleet-1 ${cpus} vCPUs aarch64 Linux \S+, fleet-2 ${cpus} vCPUs aarch64 Linux \S+$`, "m"));
  const placed = /^40 digests verified; jobs started on other members: (.+)$/m.exec(stdout)?.[1];
  assert.ok(placed, stdout);
  assert.match(placed, /fleet-2 [1-9]\d*/, "the other member started some of the jobs");
  assert.match(stdout, new RegExp(`^second command on the same guests: ${cpus} vCPUs, aarch64$`, "m"));
  for (const asset of ["/node/remoteEntry.js", "/span/manifest.json", "/span/linux-arm64/fabric-span"]) {
    assert.ok(fetched.has(asset), `the consumer fetched ${asset}`);
  }
  // openSpan picks the backend: native VM guests where the provider offers them on ARM64, which the agent needs.
  const backends = new Set(JSON.parse(/^report: (.+)$/m.exec(stdout)?.[1] ?? "[]").map(member => member.backend));
  console.log(`Span demo passed on ${[...backends].join(" and ")} guests.`);
} finally {
  await remote.close();
}
