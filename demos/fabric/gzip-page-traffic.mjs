// Run with scripts/fabric-launch.mjs and a two-host direct RDMA transport.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadNodeRemote } from "../../federation/node.mjs";
import { stdioExchange } from "./exchange.mjs";

const [role, encoded] = process.argv.slice(2);
assert.ok(role === "primary" || role === "secondary");
const spec = JSON.parse(Buffer.from(encoded, "base64"));
const entry = pathToFileURL(resolve(spec.dist ?? "dist", "node/mf-manifest.json"));
const machine = await loadNodeRemote(entry, "machine");
const fabric = {
  assetBase: new URL("./", entry),
  policy: { ownership: "off", compression: "lz4", measure: true },
  transport: { ...spec.transport, exchange: stdioExchange() },
  bootTimeoutMs: 90000,
};
const report = row => console.log("RESULT " + JSON.stringify({ trial: spec.trial, role, ...row }));
if (role === "secondary") {
  const { stats, receipts } = await machine.join({ fabric: { ...fabric, maxMemoryMiB: 256 } });
  assert.equal(stats.transport, "rdma-direct");
  report({ phase: "closed", transport: stats.transport, receipts });
} else {
  const command = await readFile(new URL("./gzip-trial.sh", import.meta.url), "utf8");
  const start = performance.now();
  const vm = await machine.boot({ cpus: 2, memoryMiB: 256, fabric: { ...fabric, primaryCpus: 1 } });
  const bootMs = performance.now() - start;
  try {
    const before = await vm.fabric.stats();
    const begin = performance.now();
    const output = await vm.exec("sh", ["-ec", "cat /sys/devices/system/cpu/online\n" + command, "gzip", "65536"],
      { signal: AbortSignal.timeout(120000) });
    const execMs = performance.now() - begin;
    assert.equal(output.exitCode, 0, output.stderr);
    assert.match(output.stdout, /^0-1\s+8 gzip round trips verified, SHA-256 [0-9a-f]{64}\s*$/);
    const after = await vm.fabric.stats();
    const counters = {};
    for (const name of ["sent", "wireBytesSent", "waited", "waitNs"]) {
      counters[name] = ["primary", "secondary"].reduce((sum, side) =>
        sum + after[side][name] - before[side][name], 0);
    }
    report({ phase: "gzip", bootMs, execMs, sha256: output.stdout.trim().split(" ").at(-1), ...counters });
  } finally { await vm.stop(); }
  report({ phase: "closed", wallMs: performance.now() - start, receipts: vm.fabric.receipts });
}
process.exit(0);
