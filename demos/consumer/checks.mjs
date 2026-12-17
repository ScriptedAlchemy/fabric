import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFabric } from "@fabric/cli/sdk";

const checks = new Map([
  ["stdin", {
    path: "native/span/test/two-host/fd0-kind.sh", on: "fleet-1", args: [],
    verify(output) {
      assert.match(output, /^null \S+ char eof$/m);
      assert.match(output, /^drained \S+ pipe eof$/m);
    },
  }],
  ["relay", {
    path: "scripts/measure-span/relay/producer.sh", on: "fleet-2", args: ["stream", "digest", "probe", "4096", "512"],
    verify(output) {
      const expected = createHash("sha256").update("relay-check:probe\n").update(Buffer.alloc(4096)).digest("hex");
      assert.equal(output.split(" ")[0], expected);
    },
  }],
]);

async function runCheck(fabric, id, loopback) {
  const { path, on, args, verify } = checks.get(id);
  const stdin = await readFile(new URL("../../" + path, import.meta.url));
  const result = await fabric.run("sh", ["-s", "--", ...args], { project: false, placement: loopback ? { on } : "fleet", stdin });
  assert.equal(result.exitCode, 0, result.stderr.toString() || result.diagnostics);
  verify(result.stdout.toString());
  const job = await fabric.inspect(result.id);
  if (loopback) assert.equal(job.receipt.provider.name, on);
  console.log(`PASS ${id} on ${job.receipt.provider.name} (${job.receipt.backend.kind})`);
}

async function consume({ home, pin, from, changes, loopback = false }) {
  await using fabric = createFabric({ home, releases: { pins: [pin] } });
  const { module: policy, origin } = await fabric.capabilities.load("repo.checks", 1, { from });
  console.log("Loaded", origin.expose, "from", origin.providerName, origin.artifactManifest);
  for (const paths of changes) {
    const ids = policy.select(paths);
    assert.ok(Array.isArray(ids) && ids.length && ids.every(id => checks.has(id)), "Expected known check IDs");
    console.log(paths.join(", "), "=>", ids.join(", "));
    const results = await Promise.allSettled(ids.map(id => runCheck(fabric, id, loopback)));
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }
}

const paths = process.argv.slice(2);
if (paths[0] === "--from") {
  const [, from, publisher, artifactManifest, ...changed] = paths;
  if (!changed.length) throw new Error("Use --from PROVIDER PUBLISHER DIGEST PATH ...");
  await consume({ from, pin: { publisher, artifactManifest }, changes: [changed] });
} else {
  const { startLoopbackFleet } = await import("../../packages/cli/src/loopback-fleet.ts");
  const { providerIdentity } = await import("@fabric/provider/provider-identity");
  const { buildPolicy } = await import("./check-release.mjs");
  const root = await mkdtemp(join(tmpdir(), "fabric-checks-"));
  process.env.FABRIC_HOME = root;
  try {
    await using fleet = await startLoopbackFleet(new AbortController().signal, ["--work-disk-mib", "256"]);
    const directory = join(root, "release");
    const publisher = await providerIdentity(join(fleet.directory, "fleet-2"));
    const pin = await buildPolicy(directory, publisher.id);
    await fleet.join("fleet-2", ["--publish-release", directory]);
    const changes = paths.length ? [paths] : [[checks.get("stdin").path], ["packages/client/src/span.ts"]];
    await consume({ home: fleet.home, from: "fleet-2", pin, changes, loopback: true });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
