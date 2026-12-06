import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseJobOutcome } from "@fabric/contract";
import { membershipWire } from "@fabric/contract/membership";
import { startLoopbackFleet } from "../../packages/cli/src/loopback-fleet.ts";
import { enrolledPool } from "../../packages/cli/src/membership.ts";

if (!existsSync(fileURLToPath(new URL("../../dist/node/mf-manifest.json", import.meta.url)))) {
  throw new Error("needs a built checkout: run npm run build");
}

const bin = fileURLToPath(new URL("../../packages/cli/src/main.ts", import.meta.url));
const signal = AbortSignal.timeout(90_000);
const shared = await mkdtemp(join(tmpdir(), "fabric-share-demo-"));
const payload = Buffer.from("hello");
await writeFile(join(shared, "hello"), payload);
const expected = createHash("sha256").update(payload).digest("hex");
await using fabric = await startLoopbackFleet(signal);
await fabric.join("fleet-2");
const pool = await enrolledPool(fabric.home);
await pool.registry.refresh();
const ready = pool.registry.list().flatMap(view => view.state === "ready" ? [view] : []);
const exporter = ready.find(view => view.capabilities.name === "fleet-1");
const guest = ready.find(view => view.capabilities.name === "fleet-2");
if (!exporter || !guest) throw new Error("The share smoke needs two ready providers");

const child = spawn(process.execPath, [bin, "share", shared, "--as", "fixtures", "--allow", guest.capabilities.id, "--mode", "rw", "--ttl", "10m"], {
  env: { ...process.env, FABRIC_HOME: fabric.home }, stdio: ["ignore", "pipe", "pipe"], signal,
});
let published = "";
await new Promise((resolve, reject) => {
  child.stdout.setEncoding("utf8").on("data", chunk => {
    published += chunk;
    if (published.includes("Mount grants are issued to")) resolve();
  });
  child.once("exit", code => reject(new Error(`fabric share exited ${code}. ${published}`)));
});

try {
  const jobs = join(fabric.directory, "jobs.jsonl");
  await writeFile(jobs, JSON.stringify({
    command: "/bin/sh",
    args: ["-ec", "sum=$(sha256sum /work/hello); printf '%s\\n' \"${sum%% *}\"; printf guest > /work/from-guest"],
    memoryMiB: 128,
    where: { kind: "provider", id: guest.capabilities.id },
    mounts: [{ export: "fixtures", at: "/work", mode: "rw" }],
  }) + "\n");
  const { stdout, stderr } = await fabric.run(["batch", jobs, "--json", "--deadline", "60s"]);
  assert.equal(stderr, "");
  const rows = stdout.trimEnd().split("\n").map(line => membershipWire.document(new TextEncoder().encode(line)));
  const summary = rows.pop();
  assert.equal(summary.type, "summary");
  assert.equal(summary.done, 1);
  const row = rows[0];
  const parsed = parseJobOutcome(row.outcome);
  assert.equal(parsed.ok, true, JSON.stringify(parsed.ok ? "" : parsed.error));
  assert.equal(parsed.value.status, "done");
  assert.equal(parsed.value.exitCode, 0);
  assert.equal(parsed.value.stdout.trim(), expected);
  assert.equal(row.provider.id, guest.capabilities.id);
  assert.equal(createHash("sha256").update(await readFile(join(shared, "hello"))).digest("hex"), expected);
  assert.equal(await readFile(join(shared, "from-guest"), "utf8"), "guest");
  process.stdout.write(stdout);
} finally {
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  await rm(shared, { recursive: true, force: true });
}
